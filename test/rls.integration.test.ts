import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assertRlsAtStartup,
  generateRlsSql,
  inspectRls,
  loadMissingCrossTenantTriggers,
  loadTenantPolicies,
  runAsSystem,
  runAsTenant,
} from '../src/index';
import {
  createTestClients,
  seedTwoTenants,
  setupTestDatabase,
  withAdminClient,
  type TestClients,
} from './setup';

interface RawProjectRow {
  id: number;
  tenantId: number;
  name: string;
}

interface SettingRow {
  tid: string | null;
  sys: string | null;
}

describe('PostgreSQL 16 RLS Integration & Security Suite', () => {
  let clients: TestClients;
  let tenantA: { id: number; slug: string };
  let tenantB: { id: number; slug: string };
  let projectAId: number;
  let projectBId: number;

  beforeAll(async () => {
    await setupTestDatabase();
    clients = createTestClients();
    ({ tenantA, tenantB } = await seedTwoTenants(clients.prismaSystem));

    const projectA = await clients.prismaSystem.project.create({
      data: {
        name: 'Alpha Project',
        tenantId: tenantA.id,
        tasks: {
          create: [{ title: 'Alpha Task 1', tenantId: tenantA.id }],
        },
      },
    });
    const projectB = await clients.prismaSystem.project.create({
      data: {
        name: 'Beta Project',
        tenantId: tenantB.id,
        tasks: {
          create: [{ title: 'Beta Task 1', tenantId: tenantB.id }],
        },
      },
    });

    projectAId = projectA.id;
    projectBId = projectB.id;
  });

  afterAll(async () => {
    await clients?.disconnect();
  });

  describe('1. Startup Guard (rlsCheck)', () => {
    it('flags superuser/owner admin connection and rejects assertRlsAtStartup', async () => {
      const inspection = await inspectRls(clients.adminPrisma);
      expect(inspection.role).toBe('postgres');
      expect(inspection.problems.length).toBeGreaterThan(0);

      const combined = inspection.problems.join(' ');
      expect(combined).toContain('superuser');
      expect(combined).toContain('owns');

      await expect(
        assertRlsAtStartup(clients.adminPrisma, { maxAttempts: 1 }),
      ).rejects.toThrow(/RLS startup check failed/);
    });

    it('passes inspectRls and assertRlsAtStartup on least-privilege app_user with requirePolicies', async () => {
      const inspection = await inspectRls(clients.appPrismaUnscoped, {
        requirePolicies: true,
      });
      expect(inspection).toEqual({ role: 'app_user', problems: [] });

      const result = await assertRlsAtStartup(clients.appPrismaUnscoped, {
        requirePolicies: true,
        maxAttempts: 1,
      });
      expect(result).toEqual({ role: 'app_user', problems: [] });
    });

    it('lists tenant policies for Project, ProjectMeta, Task, and AuditLog', async () => {
      const policies = await loadTenantPolicies(clients.appPrismaUnscoped);
      const tablesWithPolicies = new Set(
        policies.filter((row) => row.p !== null).map((row) => row.t),
      );

      expect(tablesWithPolicies.has('Project')).toBe(true);
      expect(tablesWithPolicies.has('ProjectMeta')).toBe(true);
      expect(tablesWithPolicies.has('Task')).toBe(true);
      expect(tablesWithPolicies.has('AuditLog')).toBe(true);
      expect(policies.filter((row) => row.p === null)).toEqual([]);
    });

    it('reports zero missing cross-tenant triggers', async () => {
      const missing = await loadMissingCrossTenantTriggers(
        clients.appPrismaUnscoped,
      );
      expect(missing).toEqual([]);
    });
  });

  describe('2. Query & Raw SQL Isolation', () => {
    it('isolates Prisma ORM queries to the active tenant', async () => {
      const rowsA = await runAsTenant(tenantA.id, () =>
        clients.prisma.project.findMany({ orderBy: { id: 'asc' } }),
      );
      expect(rowsA.map((p) => p.id)).toEqual([projectAId]);
      expect(rowsA.every((p) => p.tenantId === tenantA.id)).toBe(true);

      const rowsB = await runAsTenant(tenantB.id, () =>
        clients.prisma.project.findMany({ orderBy: { id: 'asc' } }),
      );
      expect(rowsB.map((p) => p.id)).toEqual([projectBId]);
      expect(rowsB.every((p) => p.tenantId === tenantB.id)).toBe(true);
    });

    it('isolates standalone $queryRaw calls via Postgres RLS', async () => {
      const rawA = await runAsTenant(tenantA.id, () =>
        clients.prisma.$queryRaw<RawProjectRow[]>`
          SELECT id, "tenantId", name FROM "Project" ORDER BY id
        `,
      );
      expect(rawA).toEqual([
        { id: projectAId, tenantId: tenantA.id, name: 'Alpha Project' },
      ]);

      const rawB = await runAsTenant(tenantB.id, () =>
        clients.prisma.$queryRaw<RawProjectRow[]>`
          SELECT id, "tenantId", name FROM "Project" ORDER BY id
        `,
      );
      expect(rawB).toEqual([
        { id: projectBId, tenantId: tenantB.id, name: 'Beta Project' },
      ]);
    });

    it('isolates $queryRaw inside tenantTransaction', async () => {
      const rawRows = await runAsTenant(tenantA.id, () =>
        clients.tenantTransaction(async (tx) =>
          tx.$queryRaw<RawProjectRow[]>`
            SELECT id, "tenantId", name FROM "Project" ORDER BY id
          `,
        ),
      );
      expect(rawRows).toEqual([
        { id: projectAId, tenantId: tenantA.id, name: 'Alpha Project' },
      ]);
    });

    it('allows prismaSystem to see all tenants via ORM and $queryRaw', async () => {
      const ormRows = await clients.prismaSystem.project.findMany({
        orderBy: { id: 'asc' },
      });
      expect(ormRows.map((p) => p.id)).toEqual([projectAId, projectBId]);

      const rawRows = await clients.prismaSystem.$queryRaw<RawProjectRow[]>`
        SELECT id, "tenantId", name FROM "Project" ORDER BY id
      `;
      expect(rawRows.map((p) => p.id)).toEqual([projectAId, projectBId]);
    });
  });

  describe('3. Transaction Semantics & Direct $transaction Guard', () => {
    it('sets RLS flags automatically on direct prisma.$transaction (interactive)', async () => {
      const result = await runAsTenant(tenantA.id, () =>
        clients.prisma.$transaction(async (tx) => {
          const settings = await tx.$queryRaw<SettingRow[]>`
            SELECT current_setting('app.tenant_id', true) AS tid,
                   current_setting('app.system', true) AS sys
          `;
          const rawProjects = await tx.$queryRaw<RawProjectRow[]>`
            SELECT id, "tenantId", name FROM "Project" ORDER BY id
          `;
          const ormProjects = await tx.project.findMany({
            orderBy: { id: 'asc' },
          });
          return { settings, rawProjects, ormProjects };
        }),
      );

      expect(result.settings).toEqual([
        { tid: String(tenantA.id), sys: 'off' },
      ]);
      expect(result.rawProjects.map((p) => p.id)).toEqual([projectAId]);
      expect(result.ormProjects.map((p) => p.id)).toEqual([projectAId]);
    });

    it('sets RLS flags automatically on direct prisma.$transaction (batch)', async () => {
      const [projects, tasks, settings] = await runAsTenant(tenantA.id, () =>
        clients.prisma.$transaction([
          clients.prisma.project.findMany({ orderBy: { id: 'asc' } }),
          clients.prisma.task.findMany({ orderBy: { id: 'asc' } }),
          clients.prisma.$queryRaw<SettingRow[]>`
            SELECT current_setting('app.tenant_id', true) AS tid,
                   current_setting('app.system', true) AS sys
          `,
        ]),
      );

      expect(projects.map((p) => p.id)).toEqual([projectAId]);
      expect(tasks.every((t) => t.tenantId === tenantA.id)).toBe(true);
      expect(tasks.length).toBeGreaterThanOrEqual(1);
      expect(settings).toEqual([{ tid: String(tenantA.id), sys: 'off' }]);
    });

    it('sets app.system = on automatically on prismaSystem.$transaction (interactive and batch)', async () => {
      const interactiveRes = await clients.prismaSystem.$transaction(
        async (tx) => {
          const settings = await tx.$queryRaw<SettingRow[]>`
            SELECT current_setting('app.tenant_id', true) AS tid,
                   current_setting('app.system', true) AS sys
          `;
          const projects = await tx.$queryRaw<RawProjectRow[]>`
            SELECT id, "tenantId", name FROM "Project" ORDER BY id
          `;
          return { settings, projects };
        },
      );

      expect(interactiveRes.settings).toEqual([{ tid: '', sys: 'on' }]);
      expect(interactiveRes.projects.map((p) => p.id)).toEqual([
        projectAId,
        projectBId,
      ]);

      const [batchProjects, batchSettings] =
        await clients.prismaSystem.$transaction([
          clients.prismaSystem.project.findMany({ orderBy: { id: 'asc' } }),
          clients.prismaSystem.$queryRaw<SettingRow[]>`
            SELECT current_setting('app.tenant_id', true) AS tid,
                   current_setting('app.system', true) AS sys
          `,
        ]);

      expect(batchProjects.map((p) => p.id)).toEqual([projectAId, projectBId]);
      expect(batchSettings).toEqual([{ tid: '', sys: 'on' }]);
    });

    it('executes queries in a single Postgres transaction (same txid_current) and rolls back on error', async () => {
      let observedTx1 = '';
      let observedTx2 = '';
      const rollbackName = 'Should-Be-Rolled-Back';

      await expect(
        runAsTenant(tenantA.id, () =>
          clients.tenantTransaction(async (tx) => {
            const first = await tx.$queryRaw<Array<{ txid: string }>>`
              SELECT txid_current()::text AS txid
            `;
            const created = await tx.project.create({
              data: { name: rollbackName } as any,
            });
            expect(created.tenantId).toBe(tenantA.id);

            const second = await tx.$queryRaw<Array<{ txid: string }>>`
              SELECT txid_current()::text AS txid
            `;
            observedTx1 = first[0]?.txid ?? '';
            observedTx2 = second[0]?.txid ?? '';

            throw new Error('force-rollback');
          }),
        ),
      ).rejects.toThrow('force-rollback');

      expect(observedTx1).not.toBe('');
      expect(observedTx1).toBe(observedTx2);

      const remaining = await clients.prismaSystem.project.findMany({
        where: { name: rollbackName },
      });
      expect(remaining).toEqual([]);
    });

    it('executes tenantBatch atomically with RLS flags set', async () => {
      const batchProjectName = 'Batch-Atomic-Project';
      const [created, settings, rawProjects] = await runAsTenant(
        tenantA.id,
        () =>
          clients.tenantBatch([
            clients.prisma.project.create({
              data: { name: batchProjectName } as any,
            }),
            clients.prisma.$queryRaw<SettingRow[]>`
              SELECT current_setting('app.tenant_id', true) AS tid,
                     current_setting('app.system', true) AS sys
            `,
            clients.prisma.$queryRaw<RawProjectRow[]>`
              SELECT id, "tenantId", name FROM "Project" ORDER BY id
            `,
          ]),
      );

      expect(created.tenantId).toBe(tenantA.id);
      expect(settings).toEqual([{ tid: String(tenantA.id), sys: 'off' }]);
      expect(rawProjects.every((p) => p.tenantId === tenantA.id)).toBe(true);
      expect(rawProjects.some((p) => p.id === created.id)).toBe(true);

      // Cleanup created project so later assertions see clean seed state
      await clients.prismaSystem.project.delete({ where: { id: created.id } });
    });
  });

  describe('4. Shared/Nullable (AuditLog) & System-Only (SystemConfig) Tables', () => {
    it('enforces shared-read / tenant-owned-write RLS on AuditLog', async () => {
      const platformLog = await clients.prismaSystem.auditLog.create({
        data: { tenantId: null, action: 'platform.boot' },
      });
      const logA = await clients.prismaSystem.auditLog.create({
        data: { tenantId: tenantA.id, action: 'tenant-a.login' },
      });
      const logB = await clients.prismaSystem.auditLog.create({
        data: { tenantId: tenantB.id, action: 'tenant-b.login' },
      });

      // Tenant A sees platform row + its own row, NOT Tenant B's row
      const visibleToA = await runAsTenant(tenantA.id, () =>
        clients.prisma.auditLog.findMany({ orderBy: { id: 'asc' } }),
      );
      expect(visibleToA.map((r) => r.id)).toEqual([platformLog.id, logA.id]);

      // Tenant A can insert a row for itself
      const ownInsert = await runAsTenant(tenantA.id, () =>
        clients.prisma.auditLog.create({
          data: { tenantId: tenantA.id, action: 'tenant-a.created' },
        }),
      );
      expect(ownInsert.tenantId).toBe(tenantA.id);

      // Tenant A CANNOT insert a platform row (tenantId: null) or Tenant B's row
      await expect(
        runAsTenant(tenantA.id, () =>
          clients.prisma.auditLog.create({
            data: { tenantId: null, action: 'forged.platform' },
          }),
        ),
      ).rejects.toThrow();

      await expect(
        runAsTenant(tenantA.id, () =>
          clients.prisma.auditLog.create({
            data: { tenantId: tenantB.id, action: 'forged.tenant-b' },
          }),
        ),
      ).rejects.toThrow();

      // Tenant A CANNOT update or delete the platform row (tenantId: null)
      const updatePlatformMany = await runAsTenant(tenantA.id, () =>
        clients.prisma.auditLog.updateMany({
          where: { id: platformLog.id },
          data: { action: 'tampered.platform' },
        }),
      );
      expect(updatePlatformMany.count).toBe(0);

      const deletePlatformMany = await runAsTenant(tenantA.id, () =>
        clients.prisma.auditLog.deleteMany({
          where: { id: platformLog.id },
        }),
      );
      expect(deletePlatformMany.count).toBe(0);

      await expect(
        runAsTenant(tenantA.id, () =>
          clients.prisma.auditLog.update({
            where: { id: platformLog.id },
            data: { action: 'tampered.platform' },
          }),
        ),
      ).rejects.toThrow();

      // Tenant A CANNOT update or delete Tenant B's row
      const updateBMany = await runAsTenant(tenantA.id, () =>
        clients.prisma.auditLog.updateMany({
          where: { id: logB.id },
          data: { action: 'tampered.b' },
        }),
      );
      expect(updateBMany.count).toBe(0);

      const deleteBMany = await runAsTenant(tenantA.id, () =>
        clients.prisma.auditLog.deleteMany({
          where: { id: logB.id },
        }),
      );
      expect(deleteBMany.count).toBe(0);

      // Verify platform row and Tenant B row remain intact
      const intactPlatform = await clients.prismaSystem.auditLog.findUnique({
        where: { id: platformLog.id },
      });
      const intactB = await clients.prismaSystem.auditLog.findUnique({
        where: { id: logB.id },
      });
      expect(intactPlatform?.action).toBe('platform.boot');
      expect(intactB?.action).toBe('tenant-b.login');
    });

    it('restricts SystemConfig exclusively to system mode', async () => {
      const sysRow = await clients.prismaSystem.systemConfig.create({
        data: { key: 'maintenance_mode', value: 'false' },
      });
      expect(sysRow.key).toBe('maintenance_mode');

      // Tenant mode cannot read or write SystemConfig
      const tenantRead = await runAsTenant(tenantA.id, () =>
        clients.prisma.systemConfig.findMany(),
      );
      expect(tenantRead).toEqual([]);

      await expect(
        runAsTenant(tenantA.id, () =>
          clients.prisma.systemConfig.create({
            data: { key: 'tenant_inject', value: 'nope' },
          }),
        ),
      ).rejects.toThrow();

      // runAsSystem and prismaSystem can read and write SystemConfig
      const runAsSysRows = await runAsSystem(() =>
        clients.prisma.systemConfig.findMany({ orderBy: { id: 'asc' } }),
      );
      expect(runAsSysRows.map((r) => r.key)).toEqual(['maintenance_mode']);

      const createdViaRunAsSystem = await runAsSystem(() =>
        clients.prisma.systemConfig.create({
          data: { key: 'feature_flag', value: 'enabled' },
        }),
      );
      expect(createdViaRunAsSystem.value).toBe('enabled');

      const prismaSysRows = await clients.prismaSystem.systemConfig.findMany({
        orderBy: { id: 'asc' },
      });
      expect(prismaSysRows.map((r) => r.key)).toEqual([
        'maintenance_mode',
        'feature_flag',
      ]);
    });
  });

  describe('5. Fail-Closed Context', () => {
    it('throws when querying a root model outside runAsTenant / runAsSystem', async () => {
      await expect(clients.prisma.project.findMany()).rejects.toThrow(
        /Tenant context missing or invalid/,
      );
    });

    it('returns zero rows for raw SQL on strict tables outside any context', async () => {
      const rows = await clients.prisma.$queryRaw<RawProjectRow[]>`
        SELECT id, "tenantId", name FROM "Project"
      `;
      expect(rows).toEqual([]);
    });
  });

  describe('6. Pool Isolation Under Concurrency', () => {
    it('never leaks rows or GUCs across 20 concurrent interleaved tenant/system operations', async () => {
      const tasks = Array.from({ length: 20 }, (_, idx) => {
        const mode = idx % 3;

        if (mode === 0) {
          return runAsTenant(tenantA.id, async () => {
            const orm = await clients.prisma.project.findMany();
            const raw = await clients.prisma.$queryRaw<RawProjectRow[]>`
              SELECT id, "tenantId", name FROM "Project"
            `;
            const settings = await clients.prisma.$queryRaw<SettingRow[]>`
              SELECT current_setting('app.tenant_id', true) AS tid,
                     current_setting('app.system', true) AS sys
            `;

            expect(orm.map((p) => p.id)).toEqual([projectAId]);
            expect(raw.map((p) => p.id)).toEqual([projectAId]);
            expect(settings).toEqual([
              { tid: String(tenantA.id), sys: 'off' },
            ]);
          });
        }

        if (mode === 1) {
          return runAsTenant(tenantB.id, async () => {
            const orm = await clients.prisma.project.findMany();
            const raw = await clients.prisma.$queryRaw<RawProjectRow[]>`
              SELECT id, "tenantId", name FROM "Project"
            `;
            const settings = await clients.prisma.$queryRaw<SettingRow[]>`
              SELECT current_setting('app.tenant_id', true) AS tid,
                     current_setting('app.system', true) AS sys
            `;

            expect(orm.map((p) => p.id)).toEqual([projectBId]);
            expect(raw.map((p) => p.id)).toEqual([projectBId]);
            expect(settings).toEqual([
              { tid: String(tenantB.id), sys: 'off' },
            ]);
          });
        }

        return runAsSystem(async () => {
          const orm = await clients.prisma.project.findMany({
            orderBy: { id: 'asc' },
          });
          const raw = await clients.prisma.$queryRaw<RawProjectRow[]>`
            SELECT id, "tenantId", name FROM "Project" ORDER BY id
          `;
          const settings = await clients.prisma.$queryRaw<SettingRow[]>`
            SELECT current_setting('app.tenant_id', true) AS tid,
                   current_setting('app.system', true) AS sys
          `;

          expect(orm.map((p) => p.id)).toEqual([projectAId, projectBId]);
          expect(raw.map((p) => p.id)).toEqual([projectAId, projectBId]);
          expect(settings).toEqual([{ tid: '', sys: 'on' }]);
        });
      });

      await Promise.all(tasks);
    });
  });

  describe('7. UUID / String Tenant ID End-to-End Check', () => {
    it('isolates UUID-keyed tables using ::uuid RLS policies', async () => {
      const uuidA = '11111111-1111-4111-8111-111111111111';
      const uuidB = '22222222-2222-4222-8222-222222222222';

      await withAdminClient(async (client) => {
        await client.query(`DROP TABLE IF EXISTS "public"."UuidItem";`);
        await client.query(`
          CREATE TABLE "public"."UuidItem" (
            id text PRIMARY KEY,
            "tenantId" uuid NOT NULL,
            label text NOT NULL
          );
        `);

        const uuidRlsSql = generateRlsSql({
          mode: 'explicit',
          createRole: false,
          idType: 'uuid',
          strictTables: ['UuidItem'],
        });
        await client.query(uuidRlsSql);
        await client.query(
          `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "public"."UuidItem" TO "app_user";`,
        );

        await client.query(
          `INSERT INTO "public"."UuidItem" (id, "tenantId", label) VALUES ($1, $2::uuid, $3), ($4, $5::uuid, $6);`,
          ['item-a', uuidA, 'Tenant A UUID Item', 'item-b', uuidB, 'Tenant B UUID Item'],
        );
      });

      try {
        interface UuidRow {
          id: string;
          tenantId: string;
          label: string;
        }

        const rowsA = await runAsTenant(uuidA, () =>
          clients.prisma.$queryRaw<UuidRow[]>`
            SELECT id, "tenantId"::text AS "tenantId", label
            FROM "public"."UuidItem"
            ORDER BY id
          `,
        );
        expect(rowsA).toEqual([
          { id: 'item-a', tenantId: uuidA, label: 'Tenant A UUID Item' },
        ]);

        const rowsB = await runAsTenant(uuidB, () =>
          clients.prisma.$queryRaw<UuidRow[]>`
            SELECT id, "tenantId"::text AS "tenantId", label
            FROM "public"."UuidItem"
            ORDER BY id
          `,
        );
        expect(rowsB).toEqual([
          { id: 'item-b', tenantId: uuidB, label: 'Tenant B UUID Item' },
        ]);

        // Cross-tenant INSERT under uuidA with uuidB must be blocked by RLS WITH CHECK
        await expect(
          runAsTenant(uuidA, () =>
            clients.prisma.$executeRaw`
              INSERT INTO "public"."UuidItem" (id, "tenantId", label)
              VALUES ('forged', ${uuidB}::uuid, 'Forged')
            `,
          ),
        ).rejects.toThrow();

        // System mode sees both UUID rows
        const rowsSys = await clients.prismaSystem.$queryRaw<UuidRow[]>`
          SELECT id, "tenantId"::text AS "tenantId", label
          FROM "public"."UuidItem"
          ORDER BY id
        `;
        expect(rowsSys.map((r) => r.id)).toEqual(['item-a', 'item-b']);
      } finally {
        await withAdminClient(async (client) => {
          await client.query(`DROP TABLE IF EXISTS "public"."UuidItem";`);
        });
      }
    });
  });
});
