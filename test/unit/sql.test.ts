import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli';
import {
  generateCrossTenantTriggerSql,
  generateRlsSql,
  type PgIdType,
} from '../../src/sql';

const normalizeLf = (s: string): string => s.replace(/\r\n/g, '\n');

describe('sql generation & CLI', () => {
  it('matches checked-in sql/rls-setup.sql and sql/cross-tenant-triggers.sql templates', () => {
    const rlsPath = fileURLToPath(new URL('../../sql/rls-setup.sql', import.meta.url));
    const triggersPath = fileURLToPath(
      new URL('../../sql/cross-tenant-triggers.sql', import.meta.url),
    );

    const rlsTemplate = normalizeLf(readFileSync(rlsPath, 'utf8'));
    const triggersTemplate = normalizeLf(readFileSync(triggersPath, 'utf8'));

    expect(rlsTemplate).toBe(generateRlsSql());
    expect(triggersTemplate).toBe(generateCrossTenantTriggerSql());
  });

  it('supports all 4 idType values (int, bigint, text, uuid) with appropriate casts', () => {
    const castExpectations: Array<{ idType: PgIdType; expectedExpr: string }> = [
      {
        idType: 'int',
        expectedExpr: "(SELECT nullif(current_setting('app.tenant_id', true), '')::int)",
      },
      {
        idType: 'bigint',
        expectedExpr: "(SELECT nullif(current_setting('app.tenant_id', true), '')::bigint)",
      },
      {
        idType: 'uuid',
        expectedExpr: "(SELECT nullif(current_setting('app.tenant_id', true), '')::uuid)",
      },
      {
        idType: 'text',
        expectedExpr: "(SELECT nullif(current_setting('app.tenant_id', true), ''))",
      },
    ];

    for (const { idType, expectedExpr } of castExpectations) {
      const sql = generateRlsSql({
        mode: 'explicit',
        strictTables: ['Project'],
        idType,
      });
      expect(sql).toContain(expectedExpr);
      if (idType === 'text') {
        expect(sql).not.toContain("::text)");
      }
    }
  });

  it('generates explicit mode SQL with strictTables, sharedTables, systemOnlyTables, tenantTable, forRole, forceRls, and createRole=false', () => {
    const sql = generateRlsSql({
      mode: 'explicit',
      schema: 'app_schema',
      role: 'svc_app',
      forRole: 'migrator',
      createRole: false,
      forceRls: true,
      tenantColumn: 'orgId',
      strictTables: ['Project', 'Task'],
      sharedTables: ['AuditLog'],
      systemOnlyTables: ['SystemConfig'],
      tenantTable: { table: 'Tenant', idColumn: 'id', allowTenantSelect: true },
    });

    expect(sql).not.toMatch(/^\s*CREATE ROLE/m);
    expect(sql).not.toMatch(/^ALTER DEFAULT PRIVILEGES/m);

    expect(sql).toContain('ALTER TABLE "app_schema"."Project" ENABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('ALTER TABLE "app_schema"."Project" FORCE ROW LEVEL SECURITY;');
    expect(sql).toContain('CREATE POLICY tenant_isolation ON "app_schema"."Project"');
    expect(sql).toContain('CREATE POLICY tenant_isolation ON "app_schema"."Task"');

    expect(sql).toContain('CREATE POLICY tenant_select ON "app_schema"."AuditLog"');
    expect(sql).toContain('"orgId" IS NULL');
    expect(sql).toContain('CREATE POLICY tenant_insert ON "app_schema"."AuditLog"');
    expect(sql).toContain('CREATE POLICY tenant_update ON "app_schema"."AuditLog"');
    expect(sql).toContain('CREATE POLICY tenant_delete ON "app_schema"."AuditLog"');

    expect(sql).toContain('CREATE POLICY system_only ON "app_schema"."SystemConfig"');

    expect(sql).toContain('CREATE POLICY tenant_self_select ON "app_schema"."Tenant"');
    expect(sql).toContain('CREATE POLICY tenant_system_insert ON "app_schema"."Tenant"');
    expect(sql).toContain('CREATE POLICY tenant_system_update ON "app_schema"."Tenant"');
    expect(sql).toContain('CREATE POLICY tenant_system_delete ON "app_schema"."Tenant"');

    // Verify forRole emits FOR ROLE when createRole is true
    const withRoleSql = generateRlsSql({
      mode: 'explicit',
      strictTables: ['Project'],
      role: 'svc_app',
      forRole: 'migrator',
      createRole: true,
    });
    expect(withRoleSql).toContain(
      'ALTER DEFAULT PRIVILEGES FOR ROLE "migrator" IN SCHEMA "public" GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO "svc_app";',
    );
    expect(withRoleSql).toContain(
      'ALTER DEFAULT PRIVILEGES FOR ROLE "migrator" IN SCHEMA "public" GRANT USAGE, SELECT ON SEQUENCES TO "svc_app";',
    );
  });

  it('generates fail-closed auto mode SQL defaulting unclassified and nullable-tenant tables to system_only', () => {
    const sql = generateRlsSql({ mode: 'auto' });

    expect(sql).toContain('AND a.attnotnull');
    expect(sql).toContain('IF r.has_not_null_tenant_col THEN');
    expect(sql).toContain('CREATE POLICY tenant_isolation');
    expect(sql).toContain('ELSE');
    expect(sql).toContain('CREATE POLICY system_only');
    expect(sql).toContain('ENABLE ROW LEVEL SECURITY');
  });

  it('rejects overlapping table classifications across strictTables and systemOnlyTables', () => {
    expect(() =>
      generateRlsSql({
        mode: 'explicit',
        strictTables: ['Project'],
        systemOnlyTables: ['Project'],
      }),
    ).toThrow(/Conflicting RLS table classification: "Project"/);
  });

  it('rejects SQL injection attempts and invalid options', () => {
    // Bad idType
    expect(() => generateRlsSql({ idType: 'varchar' as PgIdType })).toThrow(/Invalid idType/);

    // Bad GUC settings (missing dot or invalid chars)
    expect(() => generateRlsSql({ pgTenantSetting: 'tenant_id' })).toThrow(/Invalid pgTenantSetting/);
    expect(() => generateRlsSql({ pgSystemSetting: 'app.sys-flag' })).toThrow(
      /Invalid pgSystemSetting/,
    );
    expect(() => generateRlsSql({ pgTenantSetting: "app.id'; DROP TABLE x;--" })).toThrow(
      /Invalid pgTenantSetting/,
    );

    // Bad errorCode
    expect(() => generateCrossTenantTriggerSql({ errorCode: 'kt001' })).toThrow(
      /Invalid errorCode/,
    );
    expect(() => generateCrossTenantTriggerSql({ errorCode: 'KT01' })).toThrow(
      /Invalid errorCode/,
    );
    expect(() => generateCrossTenantTriggerSql({ errorCode: "KT001'" })).toThrow(
      /Invalid errorCode/,
    );

    // Identifier containing $, \n, \0, or > 63 UTF-8 bytes
    expect(() => generateRlsSql({ schema: 'bad$schema' })).toThrow(/\$/);
    expect(() => generateRlsSql({ role: 'bad\nrole' })).toThrow(/NUL or newline/);
    expect(() => generateRlsSql({ tenantColumn: 'bad\0col' })).toThrow(/NUL or newline/);
    expect(() => generateRlsSql({ strictTables: ['a'.repeat(64)] })).toThrow(/63 bytes/);
    // Multi-byte UTF-8 > 63 bytes even if string length <= 63
    expect(() => generateRlsSql({ strictTables: ['é'.repeat(32)] })).toThrow(/63 bytes/);

    // triggerPrefix >= 'RI_' or prefix of 'RI_'
    for (const badPrefix of ['RI_', 'ZZ_', 'R']) {
      expect(() => generateCrossTenantTriggerSql({ triggerPrefix: badPrefix })).toThrow(
        /Invalid triggerPrefix/,
      );
    }
  });

  describe('runCli', () => {
    it('supports `sql --role my_app --id-type uuid`', () => {
      const res = runCli(['sql', '--role', 'my_app', '--id-type', 'uuid']);
      expect(res.exitCode).toBe(0);
      expect(res.stderr).toBe('');
      expect(res.stdout).toContain('CREATE ROLE "my_app"');
      expect(res.stdout).toContain("::uuid");
      expect(res.stdout).toContain('ensure_cross_tenant_triggers()');
    });

    it('supports `sql rls --strict-tables Project,Task`', () => {
      const res = runCli(['sql', 'rls', '--strict-tables', 'Project,Task']);
      expect(res.exitCode).toBe(0);
      expect(res.stderr).toBe('');
      expect(res.stdout).toContain('CREATE POLICY tenant_isolation ON "public"."Project"');
      expect(res.stdout).toContain('CREATE POLICY tenant_isolation ON "public"."Task"');
      expect(res.stdout).not.toContain('check_same_tenant_ref');
    });

    it('supports `sql triggers --protect-parent-tenant-update`', () => {
      const res = runCli(['sql', 'triggers', '--protect-parent-tenant-update']);
      expect(res.exitCode).toBe(0);
      expect(res.stderr).toBe('');
      expect(res.stdout).toContain('prevent_tenant_change()');
      expect(res.stdout).toContain('BEFORE UPDATE OF');
      expect(res.stdout).not.toContain('CREATE ROLE');
    });

    it('writes --help to stderr with exitCode 0 and empty stdout', () => {
      const res = runCli(['--help']);
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toBe('');
      expect(res.stderr).toContain('Usage:');
      expect(res.stderr).toContain('prisma-pg-rls sql');
    });

    it('writes invalid flags to stderr with non-zero exitCode and empty stdout', () => {
      const res = runCli(['sql', '--nonexistent-flag']);
      expect(res.exitCode).not.toBe(0);
      expect(res.stdout).toBe('');
      expect(res.stderr).toContain('Error:');
    });
  });
});
