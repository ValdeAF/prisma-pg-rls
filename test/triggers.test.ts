import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  generateCrossTenantTriggerSql,
  loadMissingCrossTenantTriggers,
  runAsTenant,
} from '../src/index';
import {
  createTestClients,
  seedTwoTenants,
  setupTestDatabase,
  withAdminClient,
  type TestClients,
} from './setup';

function extractErrorText(err: unknown): string {
  if (err instanceof Error) {
    const extra = err as Error & {
      code?: unknown;
      detail?: unknown;
      meta?: unknown;
    };
    const parts = [
      err.message,
      typeof extra.code === 'string' ? extra.code : '',
      typeof extra.detail === 'string' ? extra.detail : '',
      extra.meta !== undefined ? JSON.stringify(extra.meta) : '',
    ];
    return parts.join(' ');
  }
  return String(err);
}

async function expectKt001(
  promise: Promise<unknown>,
  expectedReason: 'cross_tenant_reference' | 'tenant_id_immutable',
): Promise<string> {
  try {
    await promise;
  } catch (err) {
    const text = extractErrorText(err);
    expect(text).toContain('KT001');
    expect(text).toContain(expectedReason);
    return text;
  }
  throw new Error(
    `Expected promise to reject with KT001 (${expectedReason}), but it resolved`,
  );
}

describe('PostgreSQL Cross-Tenant FK & Immutability Triggers', () => {
  let clients: TestClients;
  let tenantA: { id: number; slug: string };
  let tenantB: { id: number; slug: string };
  let projectA1Id: number;
  let projectA2Id: number;
  let projectBId: number;

  beforeAll(async () => {
    await setupTestDatabase({ protectParentTenantUpdate: false });
    clients = createTestClients();
    ({ tenantA, tenantB } = await seedTwoTenants(clients.prismaSystem));

    const projectA1 = await clients.prismaSystem.project.create({
      data: { name: 'Trigger Project A1', tenantId: tenantA.id },
    });
    const projectA2 = await clients.prismaSystem.project.create({
      data: { name: 'Trigger Project A2', tenantId: tenantA.id },
    });
    const projectB = await clients.prismaSystem.project.create({
      data: { name: 'Trigger Project B', tenantId: tenantB.id },
    });

    projectA1Id = projectA1.id;
    projectA2Id = projectA2.id;
    projectBId = projectB.id;
  });

  afterAll(async () => {
    await clients?.disconnect();
  });

  it('1. rejects cross-tenant FK references with KT001 in both tenant mode and system mode', async () => {
    // Tenant A passing Tenant B's projectId as a raw scalar FK
    await expectKt001(
      runAsTenant(tenantA.id, () =>
        clients.prisma.task.create({
          data: {
            title: 'Leak',
            projectId: projectBId,
          } as any,
        }),
      ),
      'cross_tenant_reference',
    );

    // Even in system mode (bypassing RLS), KT001 still prevents cross-tenant FK corruption
    await expectKt001(
      clients.prismaSystem.task.create({
        data: {
          title: 'SysLeak',
          tenantId: tenantA.id,
          projectId: projectBId,
        },
      }),
      'cross_tenant_reference',
    );
  });

  it('2. anti-oracle ordering: non-existent parent ID fails identically with KT001 before RI_ConstraintTrigger_*', async () => {
    const crossTenantErr = await expectKt001(
      runAsTenant(tenantA.id, () =>
        clients.prisma.task.create({
          data: {
            title: 'ProbeExistingOtherTenant',
            projectId: projectBId,
          } as any,
        }),
      ),
      'cross_tenant_reference',
    );

    const nonExistentErr = await expectKt001(
      runAsTenant(tenantA.id, () =>
        clients.prisma.task.create({
          data: {
            title: 'ProbeNonExistent',
            projectId: 999999,
          } as any,
        }),
      ),
      'cross_tenant_reference',
    );

    // Neither error leaks Postgres FK violation SQLSTATE 23503 / Prisma P2003
    expect(crossTenantErr).not.toContain('23503');
    expect(nonExistentErr).not.toContain('23503');
    expect(nonExistentErr).not.toContain('P2003');
  });

  it('3. allows same-tenant FK create/update and rejects updating FK to another tenant’s parent', async () => {
    const created = await runAsTenant(tenantA.id, () =>
      clients.prisma.task.create({
        data: {
          title: 'Valid Task',
          projectId: projectA1Id,
        } as any,
      }),
    );
    expect(created.tenantId).toBe(tenantA.id);
    expect(created.projectId).toBe(projectA1Id);

    // Moving Task to another Tenant A project succeeds
    const moved = await runAsTenant(tenantA.id, () =>
      clients.prisma.task.update({
        where: { id: created.id },
        data: { projectId: projectA2Id },
      }),
    );
    expect(moved.projectId).toBe(projectA2Id);

    // Moving Task to Tenant B's project fails with KT001
    await expectKt001(
      runAsTenant(tenantA.id, () =>
        clients.prisma.task.update({
          where: { id: created.id },
          data: { projectId: projectBId },
        }),
      ),
      'cross_tenant_reference',
    );

    // Moving Task in system mode to Tenant B's project also fails with KT001
    await expectKt001(
      clients.prismaSystem.task.update({
        where: { id: created.id },
        data: { projectId: projectBId },
      }),
      'cross_tenant_reference',
    );
  });

  it('4. enforces parent tenantId immutability with KT001 when protectParentTenantUpdate is enabled', async () => {
    const immutabilitySql = generateCrossTenantTriggerSql({
      protectParentTenantUpdate: true,
    });

    await withAdminClient(async (client) => {
      await client.query(immutabilitySql);

      // Even admin/postgres cannot re-home a referenced parent row to another tenant
      await expectKt001(
        client.query(`UPDATE "public"."Project" SET "tenantId" = $1 WHERE id = $2`, [
          tenantB.id,
          projectA1Id,
        ]),
        'tenant_id_immutable',
      );

      // Updating non-tenant columns on Project still succeeds
      const okUpdate = await client.query(
        `UPDATE "public"."Project" SET name = $1 WHERE id = $2`,
        ['Trigger Project A1 Renamed', projectA1Id],
      );
      expect(okUpdate.rowCount).toBe(1);
    });

    // System client also blocked by KT001
    await expectKt001(
      clients.prismaSystem.$executeRaw`
        UPDATE "public"."Project" SET "tenantId" = ${tenantB.id} WHERE id = ${projectA1Id}
      `,
      'tenant_id_immutable',
    );
  });

  it('5. truncates >63-byte CrossTenant_* trigger names safely and preserves enforcement', async () => {
    const longParentTable =
      'LongParentTable_0123456789_0123456789_0123456789_01234567';
    const longChildTable =
      'LongChildTable_0123456789_0123456789_0123456789_012345678';
    const longFkColumn = 'long_parent_reference_id';

    expect(Buffer.byteLength(longParentTable, 'utf8')).toBeGreaterThan(55);
    expect(Buffer.byteLength(longParentTable, 'utf8')).toBeLessThanOrEqual(63);
    expect(Buffer.byteLength(longChildTable, 'utf8')).toBeGreaterThan(55);
    expect(Buffer.byteLength(longChildTable, 'utf8')).toBeLessThanOrEqual(63);
    expect(
      Buffer.byteLength(`CrossTenant_${longChildTable}_${longFkColumn}`, 'utf8'),
    ).toBeGreaterThan(63);

    await withAdminClient(async (client) => {
      await client.query(`DROP TABLE IF EXISTS "public"."${longChildTable}";`);
      await client.query(`DROP TABLE IF EXISTS "public"."${longParentTable}";`);

      try {
        await client.query(`
          CREATE TABLE "public"."${longParentTable}" (
            id serial PRIMARY KEY,
            "tenantId" int NOT NULL
          );
          CREATE TABLE "public"."${longChildTable}" (
            id serial PRIMARY KEY,
            "tenantId" int NOT NULL,
            "${longFkColumn}" int NOT NULL REFERENCES "public"."${longParentTable}"(id)
          );
        `);

        await client.query(`SELECT public.ensure_cross_tenant_triggers();`);

        const { rows: childTriggers } = await client.query<{ tgname: string }>(
          `SELECT tg.tgname
           FROM pg_catalog.pg_trigger tg
           JOIN pg_catalog.pg_class cl ON cl.oid = tg.tgrelid
           JOIN pg_catalog.pg_namespace ns ON ns.oid = cl.relnamespace
           WHERE ns.nspname = 'public'
             AND cl.relname = $1
             AND NOT tg.tgisinternal
             AND tg.tgname LIKE 'CrossTenant_%'`,
          [longChildTable],
        );

        expect(childTriggers).toHaveLength(1);
        const childTriggerName = childTriggers[0]?.tgname ?? '';
        expect(childTriggerName.startsWith('CrossTenant_')).toBe(true);
        expect(Buffer.byteLength(childTriggerName, 'utf8')).toBeLessThanOrEqual(
          63,
        );
        expect(childTriggerName).toMatch(/_[0-9a-f]{8}$/);

        // rlsCheck also recognizes the hashed truncated trigger name
        const missing = await loadMissingCrossTenantTriggers(
          clients.appPrismaUnscoped,
        );
        expect(missing).toEqual([]);

        // Verify the truncated trigger enforces cross-tenant integrity at runtime
        const parentRes = await client.query<{ id: number }>(
          `INSERT INTO "public"."${longParentTable}" ("tenantId") VALUES ($1) RETURNING id`,
          [tenantB.id],
        );
        const parentId = parentRes.rows[0]?.id;
        expect(parentId).toBeDefined();

        await expectKt001(
          client.query(
            `INSERT INTO "public"."${longChildTable}" ("tenantId", "${longFkColumn}") VALUES ($1, $2)`,
            [tenantA.id, parentId],
          ),
          'cross_tenant_reference',
        );

        const okInsert = await client.query(
          `INSERT INTO "public"."${longChildTable}" ("tenantId", "${longFkColumn}") VALUES ($1, $2) RETURNING id`,
          [tenantB.id, parentId],
        );
        expect(okInsert.rows).toHaveLength(1);
      } finally {
        await client.query(`DROP TABLE IF EXISTS "public"."${longChildTable}";`);
        await client.query(
          `DROP TABLE IF EXISTS "public"."${longParentTable}";`,
        );
        await client.query(`SELECT public.ensure_cross_tenant_triggers();`);
      }
    });
  });
});
