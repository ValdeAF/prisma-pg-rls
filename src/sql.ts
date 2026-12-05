export type PgIdType = 'int' | 'bigint' | 'text' | 'uuid';

export interface TenantTableRlsOption {
  table: string;
  idColumn?: string;
  allowTenantSelect?: boolean;
}

export interface RlsSqlOptions {
  schema?: string;
  role?: string;
  forRole?: string;
  createRole?: boolean;
  tenantColumn?: string;
  idType?: PgIdType;
  pgTenantSetting?: string;
  pgSystemSetting?: string;
  forceRls?: boolean;
  revokePrismaMigrations?: boolean;
  revokePublicCreate?: boolean;
  mode?: 'explicit' | 'auto';
  strictTables?: readonly string[];
  sharedTables?: readonly string[];
  systemOnlyTables?: readonly string[];
  tenantTable?: TenantTableRlsOption;
  excludeTables?: readonly string[];
}

export interface CrossTenantTriggerSqlOptions {
  schema?: string;
  tenantColumn?: string;
  errorCode?: string;
  triggerPrefix?: string;
  allowNullParentTenant?: boolean;
  cleanupStaleTriggers?: boolean;
  warnOnCompositeFks?: boolean;
  protectParentTenantUpdate?: boolean;
  runImmediately?: boolean;
}

const VALID_ID_TYPES: ReadonlySet<string> = new Set(['int', 'bigint', 'text', 'uuid']);
const GUC_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*\.[a-zA-Z_][a-zA-Z0-9_]*$/;
const ERROR_CODE_PATTERN = /^[0-9A-Z]{5}$/;

const MANAGED_POLICY_NAMES: readonly string[] = [
  'tenant_isolation',
  'tenant_select',
  'tenant_insert',
  'tenant_update',
  'tenant_delete',
  'system_only',
  'tenant_self_select',
  'tenant_system_insert',
  'tenant_system_update',
  'tenant_system_delete',
];

function quoteIdent(id: string): string {
  return `"${id.replace(/"/g, '""')}"`;
}

function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function escapePgFormat(fragment: string): string {
  return fragment.replace(/%/g, '%%');
}

function validateIdentifier(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`Invalid ${label}: must be a non-empty string`);
  }
  if (value.includes('\0') || value.includes('\r') || value.includes('\n')) {
    throw new Error(`Invalid ${label}: must not contain NUL or newline characters`);
  }
  if (value.includes('$')) {
    throw new Error(`Invalid ${label}: must not contain "$" characters`);
  }
  if (Buffer.byteLength(value, 'utf8') > 63) {
    throw new Error(`Invalid ${label}: UTF-8 byte length must be at most 63 bytes`);
  }
  return value;
}

function validateGucSetting(value: unknown, label: string): string {
  if (typeof value !== 'string' || !GUC_NAME_PATTERN.test(value)) {
    throw new Error(
      `Invalid ${label}: must match "<namespace>.<name>" using ASCII letters, digits, and underscores`
    );
  }
  return value;
}

function validateIdType(value: unknown): PgIdType {
  if (typeof value !== 'string' || !VALID_ID_TYPES.has(value)) {
    throw new Error(`Invalid idType: expected one of "int", "bigint", "text", "uuid"`);
  }
  return value as PgIdType;
}

function validateErrorCode(value: unknown): string {
  if (typeof value !== 'string' || !ERROR_CODE_PATTERN.test(value)) {
    throw new Error(`Invalid errorCode: must match /^[0-9A-Z]{5}$/`);
  }
  return value;
}

function validateTriggerPrefix(value: unknown): string {
  const prefix = validateIdentifier(value, 'triggerPrefix');
  if (!(prefix < 'RI_') || 'RI_'.startsWith(prefix)) {
    throw new Error(
      `Invalid triggerPrefix "${prefix}": must sort lexicographically strictly before "RI_" so triggers fire before PostgreSQL internal FK triggers`
    );
  }
  return prefix;
}

function validateTableList(tables: readonly string[] | undefined, label: string): string[] {
  if (tables === undefined) {
    return [];
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const table of tables) {
    const valid = validateIdentifier(table, label);
    if (!seen.has(valid)) {
      seen.add(valid);
      result.push(valid);
    }
  }
  return result;
}

function assertNoTableOverlap(groups: ReadonlyArray<{ label: string; tables: readonly string[] }>): void {
  const owners = new Map<string, string>();
  for (const group of groups) {
    for (const table of group.tables) {
      const existing = owners.get(table);
      if (existing !== undefined) {
        throw new Error(
          `Conflicting RLS table classification: "${table}" appears in both ${existing} and ${group.label}`
        );
      }
      owners.set(table, group.label);
    }
  }
}

function buildTenantExpr(pgTenantSetting: string, idType: PgIdType): string {
  const settingLit = quoteLiteral(pgTenantSetting);
  if (idType === 'text') {
    return `(SELECT nullif(current_setting(${settingLit}, true), ''))`;
  }
  return `(SELECT nullif(current_setting(${settingLit}, true), '')::${idType})`;
}

function buildSystemExpr(pgSystemSetting: string): string {
  return `(SELECT current_setting(${quoteLiteral(pgSystemSetting)}, true) = 'on')`;
}

function formatPgTextArray(items: readonly string[]): string {
  if (items.length === 0) {
    return 'ARRAY[]::text[]';
  }
  return `ARRAY[${items.map(quoteLiteral).join(', ')}]::text[]`;
}

function buildDropManagedPoliciesStatements(qualifiedTable: string): string[] {
  return MANAGED_POLICY_NAMES.map(
    (policy) => `DROP POLICY IF EXISTS ${policy} ON ${qualifiedTable};`
  );
}

function buildExplicitTableStatements(
  qualifiedTable: string,
  forceRls: boolean,
  createPolicyLines: readonly string[]
): string[] {
  const lines: string[] = [`ALTER TABLE ${qualifiedTable} ENABLE ROW LEVEL SECURITY;`];
  if (forceRls) {
    lines.push(`ALTER TABLE ${qualifiedTable} FORCE ROW LEVEL SECURITY;`);
  }
  lines.push(...buildDropManagedPoliciesStatements(qualifiedTable));
  lines.push(...createPolicyLines);
  return lines;
}

export function generateRlsSql(options?: RlsSqlOptions): string {
  const schema = validateIdentifier(options?.schema ?? 'public', 'schema');
  const role = validateIdentifier(options?.role ?? 'app_user', 'role');
  const forRole =
    options?.forRole !== undefined ? validateIdentifier(options.forRole, 'forRole') : undefined;
  const createRole = options?.createRole ?? true;
  const tenantColumn = validateIdentifier(options?.tenantColumn ?? 'tenantId', 'tenantColumn');
  const idType = validateIdType(options?.idType ?? 'int');
  const pgTenantSetting = validateGucSetting(
    options?.pgTenantSetting ?? 'app.tenant_id',
    'pgTenantSetting'
  );
  const pgSystemSetting = validateGucSetting(
    options?.pgSystemSetting ?? 'app.system',
    'pgSystemSetting'
  );
  const forceRls = options?.forceRls ?? false;
  const revokePrismaMigrations = options?.revokePrismaMigrations ?? true;
  const revokePublicCreate = options?.revokePublicCreate ?? schema === 'public';

  if (options?.mode !== undefined && options.mode !== 'explicit' && options.mode !== 'auto') {
    throw new Error(`Invalid mode: expected "explicit" or "auto"`);
  }

  const strictTables = validateTableList(options?.strictTables, 'strictTables');
  const sharedTables = validateTableList(options?.sharedTables, 'sharedTables');
  const systemOnlyTables = validateTableList(options?.systemOnlyTables, 'systemOnlyTables');
  const excludeTables = validateTableList(
    options?.excludeTables ?? ['_prisma_migrations'],
    'excludeTables'
  );

  let tenantTable: { table: string; idColumn: string; allowTenantSelect: boolean } | undefined;
  if (options?.tenantTable !== undefined) {
    tenantTable = {
      table: validateIdentifier(options.tenantTable.table, 'tenantTable.table'),
      idColumn: validateIdentifier(options.tenantTable.idColumn ?? 'id', 'tenantTable.idColumn'),
      allowTenantSelect: options.tenantTable.allowTenantSelect ?? true,
    };
  }

  assertNoTableOverlap([
    { label: 'strictTables', tables: strictTables },
    { label: 'sharedTables', tables: sharedTables },
    { label: 'systemOnlyTables', tables: systemOnlyTables },
    { label: 'tenantTable', tables: tenantTable ? [tenantTable.table] : [] },
  ]);

  const hasExplicitTableConfig =
    strictTables.length > 0 ||
    sharedTables.length > 0 ||
    systemOnlyTables.length > 0 ||
    tenantTable !== undefined;
  const mode: 'explicit' | 'auto' = options?.mode ?? (hasExplicitTableConfig ? 'explicit' : 'auto');

  const qSchema = quoteIdent(schema);
  const qRole = quoteIdent(role);
  const qTenantCol = quoteIdent(tenantColumn);
  const tenantExpr = buildTenantExpr(pgTenantSetting, idType);
  const systemExpr = buildSystemExpr(pgSystemSetting);

  const sections: string[] = [];

  // Header documentation
  sections.push(
    [
      '-- Generated by prisma-pg-rls: PostgreSQL Row-Level Security (RLS) setup.',
      '-- Every application query must run inside a transaction that sets',
      `--   set_config(${quoteLiteral(pgTenantSetting)}, '<tenant_id>', true)  (tenant mode)`,
      `--   set_config(${quoteLiteral(pgSystemSetting)}, 'on', true)            (system mode)`,
      '--',
      '-- Password bootstrap: the application role is created with NOLOGIN so secrets never live',
      '-- in migration files. Enable login and assign the password at deployment/container startup:',
      `--   ALTER ROLE ${qRole} LOGIN PASSWORD '<from-secret-store>';`,
      '--',
      '-- Default privileges (FOR ROLE): ALTER DEFAULT PRIVILEGES applies only to objects created',
      '-- by the role executing this script unless FOR ROLE <migrator_role> is specified.',
      '-- Run this migration as your schema owner role, or configure `forRole` / `--for-role`.',
      '--',
      '-- PostgreSQL 15+ views: views execute with view-owner privileges by default (bypassing RLS).',
      '-- Always define application views with `WITH (security_invoker = true)` on PostgreSQL 15+.',
    ].join('\n')
  );

  // Role & privileges block
  if (createRole) {
    const roleLines: string[] = [
      '-- Application role (NOBYPASSRLS, NOLOGIN) and least-privilege grants.',
      'DO $$',
      'BEGIN',
      `    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${quoteLiteral(role)}) THEN`,
      `        CREATE ROLE ${qRole} NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;`,
      '    END IF;',
      'END',
      '$$;',
    ];

    if (revokePublicCreate) {
      roleLines.push(`REVOKE CREATE ON SCHEMA ${qSchema} FROM PUBLIC;`);
    }

    roleLines.push(`GRANT USAGE ON SCHEMA ${qSchema} TO ${qRole};`);
    roleLines.push(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${qSchema} TO ${qRole};`);
    roleLines.push(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${qSchema} TO ${qRole};`);

    const forRoleClause = forRole !== undefined ? ` FOR ROLE ${quoteIdent(forRole)}` : '';
    roleLines.push(
      `ALTER DEFAULT PRIVILEGES${forRoleClause} IN SCHEMA ${qSchema} GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${qRole};`
    );
    roleLines.push(
      `ALTER DEFAULT PRIVILEGES${forRoleClause} IN SCHEMA ${qSchema} GRANT USAGE, SELECT ON SEQUENCES TO ${qRole};`
    );

    if (revokePrismaMigrations) {
      const migrationsRegclass = quoteLiteral(`${qSchema}."_prisma_migrations"`);
      roleLines.push(
        [
          'DO $$',
          'BEGIN',
          `    IF to_regclass(${migrationsRegclass}) IS NOT NULL THEN`,
          `        REVOKE ALL ON TABLE ${qSchema}."_prisma_migrations" FROM ${qRole};`,
          '    END IF;',
          'END',
          '$$;',
        ].join('\n')
      );
    }

    sections.push(roleLines.join('\n'));
  }

  if (mode === 'explicit') {
    if (strictTables.length > 0) {
      const block: string[] = [
        `-- Strict tenant-scoped tables (${qTenantCol} NOT NULL): readable and writable only by owning tenant or system mode.`,
      ];
      for (const table of strictTables) {
        const qualified = `${qSchema}.${quoteIdent(table)}`;
        block.push(
          ...buildExplicitTableStatements(qualified, forceRls, [
            `CREATE POLICY tenant_isolation ON ${qualified}`,
            `    FOR ALL`,
            `    USING (${qTenantCol} = ${tenantExpr} OR ${systemExpr})`,
            `    WITH CHECK (${qTenantCol} = ${tenantExpr} OR ${systemExpr});`,
          ])
        );
      }
      sections.push(block.join('\n'));
    }

    if (sharedTables.length > 0) {
      const block: string[] = [
        `-- Shared/nullable tenant tables (${qTenantCol} NULL = platform row): platform rows readable in tenant mode, writable only in system mode.`,
      ];
      for (const table of sharedTables) {
        const qualified = `${qSchema}.${quoteIdent(table)}`;
        block.push(
          ...buildExplicitTableStatements(qualified, forceRls, [
            `CREATE POLICY tenant_select ON ${qualified}`,
            `    FOR SELECT`,
            `    USING (${qTenantCol} = ${tenantExpr} OR ${qTenantCol} IS NULL OR ${systemExpr});`,
            `CREATE POLICY tenant_insert ON ${qualified}`,
            `    FOR INSERT`,
            `    WITH CHECK (${qTenantCol} = ${tenantExpr} OR ${systemExpr});`,
            `CREATE POLICY tenant_update ON ${qualified}`,
            `    FOR UPDATE`,
            `    USING (${qTenantCol} = ${tenantExpr} OR ${systemExpr})`,
            `    WITH CHECK (${qTenantCol} = ${tenantExpr} OR ${systemExpr});`,
            `CREATE POLICY tenant_delete ON ${qualified}`,
            `    FOR DELETE`,
            `    USING (${qTenantCol} = ${tenantExpr} OR ${systemExpr});`,
          ])
        );
      }
      sections.push(block.join('\n'));
    }

    if (systemOnlyTables.length > 0) {
      const block: string[] = ['-- System-only tables: accessible only in system mode.'];
      for (const table of systemOnlyTables) {
        const qualified = `${qSchema}.${quoteIdent(table)}`;
        block.push(
          ...buildExplicitTableStatements(qualified, forceRls, [
            `CREATE POLICY system_only ON ${qualified}`,
            `    FOR ALL`,
            `    USING (${systemExpr})`,
            `    WITH CHECK (${systemExpr});`,
          ])
        );
      }
      sections.push(block.join('\n'));
    }

    if (tenantTable !== undefined) {
      const qualified = `${qSchema}.${quoteIdent(tenantTable.table)}`;
      const qIdCol = quoteIdent(tenantTable.idColumn);
      const selectCond = tenantTable.allowTenantSelect
        ? `${qIdCol} = ${tenantExpr} OR ${systemExpr}`
        : systemExpr;
      const block: string[] = [
        '-- Tenant root table: self-read (if enabled) in tenant mode; all mutations restricted to system mode.',
        ...buildExplicitTableStatements(qualified, forceRls, [
          `CREATE POLICY tenant_self_select ON ${qualified}`,
          `    FOR SELECT`,
          `    USING (${selectCond});`,
          `CREATE POLICY tenant_system_insert ON ${qualified}`,
          `    FOR INSERT`,
          `    WITH CHECK (${systemExpr});`,
          `CREATE POLICY tenant_system_update ON ${qualified}`,
          `    FOR UPDATE`,
          `    USING (${systemExpr})`,
          `    WITH CHECK (${systemExpr});`,
          `CREATE POLICY tenant_system_delete ON ${qualified}`,
          `    FOR DELETE`,
          `    USING (${systemExpr});`,
        ]),
      ];
      sections.push(block.join('\n'));
    }
  } else {
    // mode === 'auto': fail-closed DO $$ block iterating all regular & partitioned tables
    const autoLines: string[] = [
      '-- Auto fail-closed RLS setup across all regular and partitioned tables in the target schema.',
      `-- Tables with a NOT NULL ${qTenantCol} column receive strict tenant_isolation;`,
      '-- explicitly listed tenant/shared/system tables receive their configured policies;',
      '-- all other tables (including unlisted nullable-tenant tables) default to system_only.',
      'DO $$',
      'DECLARE',
      `    v_schema CONSTANT text := ${quoteLiteral(schema)};`,
      `    v_tenant_col CONSTANT text := ${quoteLiteral(tenantColumn)};`,
      `    v_exclude CONSTANT text[] := ${formatPgTextArray(excludeTables)};`,
    ];

    if (tenantTable !== undefined) {
      autoLines.push(`    v_tenant_table CONSTANT text := ${quoteLiteral(tenantTable.table)};`);
      if (tenantTable.allowTenantSelect) {
        autoLines.push(`    v_tenant_id_col CONSTANT text := ${quoteLiteral(tenantTable.idColumn)};`);
      }
    }
    if (systemOnlyTables.length > 0) {
      autoLines.push(`    v_system_tables CONSTANT text[] := ${formatPgTextArray(systemOnlyTables)};`);
    }
    if (sharedTables.length > 0) {
      autoLines.push(`    v_shared_tables CONSTANT text[] := ${formatPgTextArray(sharedTables)};`);
    }
    if (strictTables.length > 0) {
      autoLines.push(`    v_strict_tables CONSTANT text[] := ${formatPgTextArray(strictTables)};`);
    }

    autoLines.push(
      `    v_managed_policies CONSTANT text[] := ${formatPgTextArray(MANAGED_POLICY_NAMES)};`,
      '    r record;',
      '    p text;',
      'BEGIN',
      '    FOR r IN',
      '        SELECT',
      '            c.relname AS tbl,',
      '            EXISTS (',
      '                SELECT 1',
      '                FROM pg_catalog.pg_attribute a',
      '                WHERE a.attrelid = c.oid',
      '                  AND a.attname = v_tenant_col',
      '                  AND a.attnum > 0',
      '                  AND NOT a.attisdropped',
      '                  AND a.attnotnull',
      '            ) AS has_not_null_tenant_col',
      '        FROM pg_catalog.pg_class c',
      '        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace',
      '        WHERE n.nspname = v_schema',
      `          AND c.relkind IN ('r', 'p')`,
      '          AND NOT (c.relname = ANY(v_exclude))',
      '        ORDER BY c.relname',
      '    LOOP',
      `        EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY', v_schema, r.tbl);`
    );

    if (forceRls) {
      autoLines.push(
        `        EXECUTE format('ALTER TABLE %I.%I FORCE ROW LEVEL SECURITY', v_schema, r.tbl);`
      );
    }

    autoLines.push(
      '        FOREACH p IN ARRAY v_managed_policies LOOP',
      `            EXECUTE format('DROP POLICY IF EXISTS %I ON %I.%I', p, v_schema, r.tbl);`,
      '        END LOOP;'
    );

    let openedIf = false;
    const branchKeyword = (): string => {
      if (!openedIf) {
        openedIf = true;
        return 'IF';
      }
      return 'ELSIF';
    };

    if (tenantTable !== undefined) {
      const selectCondFmt = tenantTable.allowTenantSelect
        ? `%3$I = ${tenantExpr} OR ${systemExpr}`
        : systemExpr;
      autoLines.push(
        `        ${branchKeyword()} r.tbl = v_tenant_table THEN`,
        `            EXECUTE format(`,
        `                $p$CREATE POLICY tenant_self_select ON %1$I.%2$I FOR SELECT USING (${selectCondFmt})$p$,`,
        tenantTable.allowTenantSelect
          ? '                v_schema, r.tbl, v_tenant_id_col'
          : '                v_schema, r.tbl',
        '            );',
        `            EXECUTE format(`,
        `                $p$CREATE POLICY tenant_system_insert ON %1$I.%2$I FOR INSERT WITH CHECK (${systemExpr})$p$,`,
        '                v_schema, r.tbl',
        '            );',
        `            EXECUTE format(`,
        `                $p$CREATE POLICY tenant_system_update ON %1$I.%2$I FOR UPDATE USING (${systemExpr}) WITH CHECK (${systemExpr})$p$,`,
        '                v_schema, r.tbl',
        '            );',
        `            EXECUTE format(`,
        `                $p$CREATE POLICY tenant_system_delete ON %1$I.%2$I FOR DELETE USING (${systemExpr})$p$,`,
        '                v_schema, r.tbl',
        '            );'
      );
    }

    if (systemOnlyTables.length > 0) {
      autoLines.push(
        `        ${branchKeyword()} r.tbl = ANY(v_system_tables) THEN`,
        '            EXECUTE format(',
        `                $p$CREATE POLICY system_only ON %1$I.%2$I FOR ALL USING (${systemExpr}) WITH CHECK (${systemExpr})$p$,`,
        '                v_schema, r.tbl',
        '            );'
      );
    }

    if (sharedTables.length > 0) {
      autoLines.push(
        `        ${branchKeyword()} r.tbl = ANY(v_shared_tables) THEN`,
        '            EXECUTE format(',
        `                $p$CREATE POLICY tenant_select ON %1$I.%2$I FOR SELECT USING (%3$I = ${tenantExpr} OR %3$I IS NULL OR ${systemExpr})$p$,`,
        '                v_schema, r.tbl, v_tenant_col',
        '            );',
        '            EXECUTE format(',
        `                $p$CREATE POLICY tenant_insert ON %1$I.%2$I FOR INSERT WITH CHECK (%3$I = ${tenantExpr} OR ${systemExpr})$p$,`,
        '                v_schema, r.tbl, v_tenant_col',
        '            );',
        '            EXECUTE format(',
        `                $p$CREATE POLICY tenant_update ON %1$I.%2$I FOR UPDATE USING (%3$I = ${tenantExpr} OR ${systemExpr}) WITH CHECK (%3$I = ${tenantExpr} OR ${systemExpr})$p$,`,
        '                v_schema, r.tbl, v_tenant_col',
        '            );',
        '            EXECUTE format(',
        `                $p$CREATE POLICY tenant_delete ON %1$I.%2$I FOR DELETE USING (%3$I = ${tenantExpr} OR ${systemExpr})$p$,`,
        '                v_schema, r.tbl, v_tenant_col',
        '            );'
      );
    }

    const strictCondition =
      strictTables.length > 0
        ? 'r.tbl = ANY(v_strict_tables) OR r.has_not_null_tenant_col'
        : 'r.has_not_null_tenant_col';

    autoLines.push(
      `        ${branchKeyword()} ${strictCondition} THEN`,
      '            EXECUTE format(',
      `                $p$CREATE POLICY tenant_isolation ON %1$I.%2$I FOR ALL USING (%3$I = ${tenantExpr} OR ${systemExpr}) WITH CHECK (%3$I = ${tenantExpr} OR ${systemExpr})$p$,`,
      '                v_schema, r.tbl, v_tenant_col',
      '            );',
      '        ELSE',
      '            EXECUTE format(',
      `                $p$CREATE POLICY system_only ON %1$I.%2$I FOR ALL USING (${systemExpr}) WITH CHECK (${systemExpr})$p$,`,
      '                v_schema, r.tbl',
      '            );',
      '        END IF;',
      '    END LOOP;',
      'END',
      '$$;'
    );

    sections.push(autoLines.join('\n'));
  }

  return `${sections.join('\n\n')}\n`;
}

export function generateCrossTenantTriggerSql(options?: CrossTenantTriggerSqlOptions): string {
  const schema = validateIdentifier(options?.schema ?? 'public', 'schema');
  const tenantColumn = validateIdentifier(options?.tenantColumn ?? 'tenantId', 'tenantColumn');
  const errorCode = validateErrorCode(options?.errorCode ?? 'KT001');
  const triggerPrefix = validateTriggerPrefix(options?.triggerPrefix ?? 'CrossTenant_');
  const allowNullParentTenant = options?.allowNullParentTenant ?? false;
  const cleanupStaleTriggers = options?.cleanupStaleTriggers ?? true;
  const warnOnCompositeFks = options?.warnOnCompositeFks ?? true;
  const protectParentTenantUpdate = options?.protectParentTenantUpdate ?? false;
  const runImmediately = options?.runImmediately ?? true;

  const qSchema = quoteIdent(schema);
  const qTenantCol = quoteIdent(tenantColumn);
  const fmtTenantCol = escapePgFormat(qTenantCol);

  const parentTenantPredicate = allowNullParentTenant
    ? `(p.${fmtTenantCol} = ($1).${fmtTenantCol} OR p.${fmtTenantCol} IS NULL)`
    : `(p.${fmtTenantCol} = ($1).${fmtTenantCol})`;

  const checkQueryTemplate = quoteLiteral(
    `SELECT ($1).%1$I IS NULL OR EXISTS (SELECT 1 FROM %2$I.%3$I p WHERE p.%4$I = ($1).%1$I AND ${parentTenantPredicate})`
  );

  const sections: string[] = [];

  // Header documentation
  sections.push(
    [
      '-- Generated by prisma-pg-rls: Cross-tenant foreign key protection triggers.',
      '-- PostgreSQL foreign key checks bypass RLS, so single-column FKs on global IDs can otherwise',
      '-- reference rows belonging to another tenant. These AFTER ROW triggers close that gap.',
      '--',
      `-- Anti-oracle ordering: trigger names start with ${quoteLiteral(triggerPrefix)}, which sorts before`,
      '-- PostgreSQL internal "RI_ConstraintTrigger_*" FK triggers. Both missing parents and',
      `-- cross-tenant parents therefore fail identically with ERRCODE = ${quoteLiteral(errorCode)}.`,
      '--',
      '-- Migrations & dropping FK columns: PostgreSQL refuses to drop a column referenced in a',
      '-- trigger\'s UPDATE OF or WHEN clause. Before dropping or renaming an FK column in a migration,',
      `-- drop its ${triggerPrefix}* trigger first, then re-run SELECT ${qSchema}.ensure_cross_tenant_triggers();`,
      '-- after the schema change.',
    ].join('\n')
  );

  // check_same_tenant_ref()
  sections.push(
    [
      `CREATE OR REPLACE FUNCTION ${qSchema}.check_same_tenant_ref() RETURNS trigger`,
      'LANGUAGE plpgsql AS $fn$',
      'DECLARE',
      '    ok boolean;',
      'BEGIN',
      `    IF NEW.${qTenantCol} IS NULL THEN`,
      '        RETURN NEW;',
      '    END IF;',
      '    EXECUTE format(',
      `        ${checkQueryTemplate},`,
      '        TG_ARGV[0], TG_ARGV[1], TG_ARGV[2], TG_ARGV[3]',
      '    ) INTO ok USING NEW;',
      '    IF NOT ok THEN',
      `        RAISE EXCEPTION 'cross_tenant_reference'`,
      `            USING ERRCODE = ${quoteLiteral(errorCode)},`,
      `                  DETAIL = TG_TABLE_NAME || '.' || TG_ARGV[0];`,
      '    END IF;',
      '    RETURN NEW;',
      'END;',
      '$fn$;',
    ].join('\n')
  );

  // Optional prevent_tenant_change()
  if (protectParentTenantUpdate) {
    sections.push(
      [
        `CREATE OR REPLACE FUNCTION ${qSchema}.prevent_tenant_change() RETURNS trigger`,
        'LANGUAGE plpgsql AS $fn$',
        'BEGIN',
        `    IF NEW.${qTenantCol} IS DISTINCT FROM OLD.${qTenantCol} THEN`,
        `        RAISE EXCEPTION 'tenant_id_immutable'`,
        `            USING ERRCODE = ${quoteLiteral(errorCode)},`,
        `                  DETAIL = TG_TABLE_NAME || ${quoteLiteral(`.${tenantColumn}`)};`,
        '    END IF;',
        '    RETURN NEW;',
        'END;',
        '$fn$;',
      ].join('\n')
    );
  }

  // ensure_cross_tenant_triggers()
  const ensureLines: string[] = [
    `CREATE OR REPLACE FUNCTION ${qSchema}.ensure_cross_tenant_triggers() RETURNS void`,
    'LANGUAGE plpgsql',
    'SET search_path = pg_catalog',
    'AS $fn$',
    'DECLARE',
    `    v_schema CONSTANT text := ${quoteLiteral(schema)};`,
    `    v_tenant_col CONSTANT text := ${quoteLiteral(tenantColumn)};`,
    `    v_prefix CONSTANT text := ${quoteLiteral(triggerPrefix)};`,
    '    r record;',
  ];

  if (protectParentTenantUpdate) {
    ensureLines.push('    par record;');
  }
  if (cleanupStaleTriggers) {
    ensureLines.push('    stale record;');
  }
  if (warnOnCompositeFks) {
    ensureLines.push('    comp record;');
  }

  ensureLines.push(
    '    trg text;',
    '    h text;',
    '    prefix_part text;',
    '    expected_triggers text[] := ARRAY[]::text[];',
    'BEGIN',
    '    FOR r IN',
    '        SELECT',
    '            cl.relname AS child,',
    '            a.attname AS col,',
    '            pns.nspname AS pschema,',
    '            pl.relname AS parent,',
    '            pa.attname AS pcol,',
    '            c.conname AS conname',
    '        FROM pg_constraint c',
    '        JOIN pg_class cl ON cl.oid = c.conrelid',
    '        JOIN pg_namespace ns ON ns.oid = cl.relnamespace',
    '        JOIN pg_class pl ON pl.oid = c.confrelid',
    '        JOIN pg_namespace pns ON pns.oid = pl.relnamespace',
    '        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]',
    '        JOIN pg_attribute pa ON pa.attrelid = c.confrelid AND pa.attnum = c.confkey[1]',
    `        WHERE c.contype = 'f'`,
    '          AND c.conparentid = 0',
    '          AND ns.nspname = v_schema',
    '          AND cardinality(c.conkey) = 1',
    '          AND a.attname <> v_tenant_col',
    '          AND EXISTS (',
    '              SELECT 1 FROM pg_attribute x',
    '              WHERE x.attrelid = c.conrelid AND x.attname = v_tenant_col AND x.attnum > 0 AND NOT x.attisdropped',
    '          )',
    '          AND EXISTS (',
    '              SELECT 1 FROM pg_attribute x',
    '              WHERE x.attrelid = c.confrelid AND x.attname = v_tenant_col AND x.attnum > 0 AND NOT x.attisdropped',
    '          )',
    '        ORDER BY cl.relname, a.attname, c.conname',
    '    LOOP',
    `        trg := format('%s%s_%s', v_prefix, r.child, r.col);`,
    '        IF octet_length(trg) > 63 THEN',
    `            h := substr(md5(r.child || '.' || r.col || '.' || r.conname), 1, 8);`,
    '            prefix_part := left(trg, 54);',
    '            WHILE octet_length(prefix_part) > 54 LOOP',
    '                prefix_part := left(prefix_part, char_length(prefix_part) - 1);',
    '            END LOOP;',
    `            trg := prefix_part || '_' || h;`,
    '        END IF;',
    `        EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I.%I', trg, v_schema, r.child);`,
    '        EXECUTE format(',
    `            'CREATE TRIGGER %I AFTER INSERT OR UPDATE OF %I, %I ON %I.%I FOR EACH ROW WHEN (NEW.%I IS NOT NULL) EXECUTE FUNCTION %I.check_same_tenant_ref(%L, %L, %L, %L)',`,
    '            trg, r.col, v_tenant_col, v_schema, r.child, r.col, v_schema, r.col, r.pschema, r.parent, r.pcol',
    '        );',
    `        expected_triggers := array_append(expected_triggers, format('%I.%I', r.child, trg));`,
    '    END LOOP;'
  );

  if (protectParentTenantUpdate) {
    ensureLines.push(
      '',
      '    FOR par IN',
      '        SELECT DISTINCT pns.nspname AS pschema, pl.relname AS parent',
      '        FROM pg_constraint c',
      '        JOIN pg_class cl ON cl.oid = c.conrelid',
      '        JOIN pg_namespace ns ON ns.oid = cl.relnamespace',
      '        JOIN pg_class pl ON pl.oid = c.confrelid',
      '        JOIN pg_namespace pns ON pns.oid = pl.relnamespace',
      '        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]',
      `        WHERE c.contype = 'f'`,
      '          AND c.conparentid = 0',
      '          AND ns.nspname = v_schema',
      '          AND cardinality(c.conkey) = 1',
      '          AND a.attname <> v_tenant_col',
      '          AND EXISTS (',
      '              SELECT 1 FROM pg_attribute x',
      '              WHERE x.attrelid = c.conrelid AND x.attname = v_tenant_col AND x.attnum > 0 AND NOT x.attisdropped',
      '          )',
      '          AND EXISTS (',
      '              SELECT 1 FROM pg_attribute x',
      '              WHERE x.attrelid = c.confrelid AND x.attname = v_tenant_col AND x.attnum > 0 AND NOT x.attisdropped',
      '          )',
      '        ORDER BY pns.nspname, pl.relname',
      '    LOOP',
      `        trg := format('%sImm_%s', v_prefix, par.parent);`,
      '        IF octet_length(trg) > 63 THEN',
      `            h := substr(md5(par.pschema || '.' || par.parent), 1, 8);`,
      '            prefix_part := left(trg, 54);',
      '            WHILE octet_length(prefix_part) > 54 LOOP',
      '                prefix_part := left(prefix_part, char_length(prefix_part) - 1);',
      '            END LOOP;',
      `            trg := prefix_part || '_' || h;`,
      '        END IF;',
      `        EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I.%I', trg, par.pschema, par.parent);`,
      '        EXECUTE format(',
      `            'CREATE TRIGGER %I BEFORE UPDATE OF %I ON %I.%I FOR EACH ROW EXECUTE FUNCTION %I.prevent_tenant_change()',`,
      '            trg, v_tenant_col, par.pschema, par.parent, v_schema',
      '        );',
      '        IF par.pschema = v_schema THEN',
      `            expected_triggers := array_append(expected_triggers, format('%I.%I', par.parent, trg));`,
      '        END IF;',
      '    END LOOP;'
    );
  }

  if (cleanupStaleTriggers) {
    ensureLines.push(
      '',
      '    FOR stale IN',
      '        SELECT cl.relname AS tbl, t.tgname AS tgname',
      '        FROM pg_trigger t',
      '        JOIN pg_class cl ON cl.oid = t.tgrelid',
      '        JOIN pg_namespace ns ON ns.oid = cl.relnamespace',
      '        WHERE ns.nspname = v_schema',
      '          AND NOT t.tgisinternal',
      '          AND left(t.tgname, char_length(v_prefix)) = v_prefix',
      `          AND NOT COALESCE(format('%I.%I', cl.relname, t.tgname) = ANY(expected_triggers), false)`,
      '        ORDER BY cl.relname, t.tgname',
      '    LOOP',
      `        EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I.%I', stale.tgname, v_schema, stale.tbl);`,
      '    END LOOP;'
    );
  }

  if (warnOnCompositeFks) {
    ensureLines.push(
      '',
      '    FOR comp IN',
      '        SELECT cl.relname AS child, c.conname AS conname, pl.relname AS parent',
      '        FROM pg_constraint c',
      '        JOIN pg_class cl ON cl.oid = c.conrelid',
      '        JOIN pg_namespace ns ON ns.oid = cl.relnamespace',
      '        JOIN pg_class pl ON pl.oid = c.confrelid',
      `        WHERE c.contype = 'f'`,
      '          AND c.conparentid = 0',
      '          AND ns.nspname = v_schema',
      '          AND cardinality(c.conkey) > 1',
      '          AND EXISTS (',
      '              SELECT 1 FROM pg_attribute x',
      '              WHERE x.attrelid = c.conrelid AND x.attname = v_tenant_col AND x.attnum > 0 AND NOT x.attisdropped',
      '          )',
      '          AND EXISTS (',
      '              SELECT 1 FROM pg_attribute x',
      '              WHERE x.attrelid = c.confrelid AND x.attname = v_tenant_col AND x.attnum > 0 AND NOT x.attisdropped',
      '          )',
      '          AND NOT EXISTS (',
      '              SELECT 1 FROM pg_attribute x',
      '              WHERE x.attrelid = c.conrelid',
      '                AND x.attname = v_tenant_col',
      '                AND x.attnum > 0',
      '                AND NOT x.attisdropped',
      '                AND x.attnum = ANY(c.conkey)',
      '          )',
      '        ORDER BY cl.relname, c.conname',
      '    LOOP',
      `        RAISE WARNING 'prisma-pg-rls: composite foreign key "%" on %.% referencing % does not include "%" and is not protected by cross-tenant triggers',`,
      '            comp.conname, v_schema, comp.child, comp.parent, v_tenant_col;',
      '    END LOOP;'
    );
  }

  ensureLines.push('END;', '$fn$;');
  sections.push(ensureLines.join('\n'));

  const tailLines: string[] = [
    `REVOKE ALL ON FUNCTION ${qSchema}.ensure_cross_tenant_triggers() FROM PUBLIC;`,
  ];
  if (runImmediately) {
    tailLines.push(`SELECT ${qSchema}.ensure_cross_tenant_triggers();`);
  }
  sections.push(tailLines.join('\n'));

  return `${sections.join('\n\n')}\n`;
}
