import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  generateCrossTenantTriggerSql,
  generateRlsSql,
  type CrossTenantTriggerSqlOptions,
  type PgIdType,
  type RlsSqlOptions,
  type TenantTableRlsOption,
} from './sql';

export interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

const VALID_TARGETS = new Set(['all', 'rls', 'triggers']);
const VALID_ID_TYPES = new Set<string>(['int', 'bigint', 'text', 'uuid']);
const VALID_MODES = new Set<string>(['explicit', 'auto']);

const HELP_TEXT = `Usage:
  prisma-pg-rls sql [all|rls|triggers] [options]

Targets:
  all                                Emit both RLS setup and cross-tenant trigger SQL (default)
  rls                                Emit PostgreSQL Row-Level Security setup SQL only
  triggers                           Emit cross-tenant foreign key trigger SQL only

Options:
  --schema <name>                    Target PostgreSQL schema (default: public)
  --role <name>                      Application role name (default: app_user)
  --for-role <name>                  Migrator role for ALTER DEFAULT PRIVILEGES FOR ROLE
  --no-role                          Skip role creation and privilege grants
  --id-type <type>                   Tenant ID SQL type: int | bigint | text | uuid (default: int)
  --tenant-column <name>             Tenant column name (default: tenantId)
  --pg-tenant-setting <guc>          PostgreSQL GUC for tenant ID (default: app.tenant_id)
  --pg-system-setting <guc>          PostgreSQL GUC for system bypass (default: app.system)
  --mode <mode>                      RLS generation mode: explicit | auto
  --strict-tables <t1,t2,...>        Comma-separated strict tenant-scoped tables
  --shared-tables <t1,t2,...>        Comma-separated shared/nullable tenant tables
  --system-tables <t1,t2,...>        Comma-separated system-only tables
  --exclude-tables <t1,t2,...>       Comma-separated tables excluded in auto mode (default: _prisma_migrations)
  --tenant-table <Table[:idCol]>     Tenant root table (optional :idCol, default id)
  --force-rls                        Also emit ALTER TABLE ... FORCE ROW LEVEL SECURITY
  --allow-null-parent-tenant         Allow child rows to reference parent rows with NULL tenantId
  --protect-parent-tenant-update     Attach BEFORE UPDATE immutability triggers on referenced parents
  --no-cleanup-stale-triggers        Do not drop stale triggers when running ensure_cross_tenant_triggers()
  --no-run                           Do not emit SELECT <schema>.ensure_cross_tenant_triggers()
  --error-code <code5>               5-char SQLSTATE code for trigger errors (default: KT001)
  --trigger-prefix <prefix>          Trigger name prefix sorting before RI_ (default: CrossTenant_)
  --out <path>                       Write generated SQL to file instead of stdout
  -h, --help                         Show this help message
  -v, --version                      Print package version
`;

function getPackageVersion(): string {
  try {
    const baseDir = typeof __dirname !== 'undefined' ? __dirname : process.cwd();
    const pkgPath = resolve(baseDir, '../package.json');
    const raw = readFileSync(pkgPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'version' in parsed &&
      typeof (parsed as { version: unknown }).version === 'string'
    ) {
      return (parsed as { version: string }).version;
    }
  } catch {
    // Fallback when package.json is not adjacent
  }
  return '0.0.0';
}

function parseCsvList(value: string): string[] {
  if (value.trim() === '') {
    return [];
  }
  return value.split(',').map((entry) => entry.trim());
}

function parseTenantTable(value: string): TenantTableRlsOption {
  const parts = value.split(':');
  if (parts.length === 1) {
    const table = parts[0]?.trim() ?? '';
    if (table.length === 0) {
      throw new Error('Invalid --tenant-table value: expected <Table> or <Table>:<idCol>');
    }
    return { table };
  }
  if (parts.length === 2) {
    const table = parts[0]?.trim() ?? '';
    const idColumn = parts[1]?.trim() ?? '';
    if (table.length === 0 || idColumn.length === 0) {
      throw new Error('Invalid --tenant-table value: expected <Table> or <Table>:<idCol>');
    }
    return { table, idColumn };
  }
  throw new Error('Invalid --tenant-table value: expected <Table> or <Table>:<idCol>');
}

function parseCliArgs(argv: readonly string[]) {
  return parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      schema: { type: 'string' },
      role: { type: 'string' },
      'for-role': { type: 'string' },
      'no-role': { type: 'boolean' },
      'id-type': { type: 'string' },
      'tenant-column': { type: 'string' },
      'pg-tenant-setting': { type: 'string' },
      'pg-system-setting': { type: 'string' },
      mode: { type: 'string' },
      'strict-tables': { type: 'string' },
      'shared-tables': { type: 'string' },
      'system-tables': { type: 'string' },
      'exclude-tables': { type: 'string' },
      'tenant-table': { type: 'string' },
      'force-rls': { type: 'boolean' },
      'allow-null-parent-tenant': { type: 'boolean' },
      'protect-parent-tenant-update': { type: 'boolean' },
      'no-cleanup-stale-triggers': { type: 'boolean' },
      'no-run': { type: 'boolean' },
      'error-code': { type: 'string' },
      'trigger-prefix': { type: 'string' },
      out: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });
}

export function runCli(argv: readonly string[]): CliResult {
  let parsed: ReturnType<typeof parseCliArgs>;
  try {
    parsed = parseCliArgs(argv);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      exitCode: 1,
      stdout: '',
      stderr: `Error: ${message}\n\n${HELP_TEXT}`,
    };
  }

  const { values, positionals } = parsed;

  if (values.help === true) {
    return { exitCode: 0, stdout: '', stderr: HELP_TEXT };
  }

  if (values.version === true) {
    return { exitCode: 0, stdout: `${getPackageVersion()}\n`, stderr: '' };
  }

  const subcommand = positionals[0];
  if (subcommand === undefined) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: `Error: missing subcommand (expected "sql")\n\n${HELP_TEXT}`,
    };
  }

  if (subcommand !== 'sql') {
    return {
      exitCode: 1,
      stdout: '',
      stderr: `Error: unknown subcommand "${subcommand}" (expected "sql")\n\n${HELP_TEXT}`,
    };
  }

  if (positionals.length > 2) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: `Error: unexpected argument "${positionals[2] ?? ''}"\n\n${HELP_TEXT}`,
    };
  }

  const target = positionals[1] ?? 'all';
  if (!VALID_TARGETS.has(target)) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: `Error: unknown target "${target}" (expected "all", "rls", or "triggers")\n\n${HELP_TEXT}`,
    };
  }

  try {
    const rlsOptions: RlsSqlOptions = {};
    const triggerOptions: CrossTenantTriggerSqlOptions = {};

    if (typeof values.schema === 'string') {
      rlsOptions.schema = values.schema;
      triggerOptions.schema = values.schema;
    }
    if (typeof values.role === 'string') {
      rlsOptions.role = values.role;
    }
    if (typeof values['for-role'] === 'string') {
      rlsOptions.forRole = values['for-role'];
    }
    if (values['no-role'] === true) {
      rlsOptions.createRole = false;
    }
    if (typeof values['id-type'] === 'string') {
      if (!VALID_ID_TYPES.has(values['id-type'])) {
        throw new Error(
          `Invalid --id-type "${values['id-type']}": expected one of int, bigint, text, uuid`
        );
      }
      rlsOptions.idType = values['id-type'] as PgIdType;
    }
    if (typeof values['tenant-column'] === 'string') {
      rlsOptions.tenantColumn = values['tenant-column'];
      triggerOptions.tenantColumn = values['tenant-column'];
    }
    if (typeof values['pg-tenant-setting'] === 'string') {
      rlsOptions.pgTenantSetting = values['pg-tenant-setting'];
    }
    if (typeof values['pg-system-setting'] === 'string') {
      rlsOptions.pgSystemSetting = values['pg-system-setting'];
    }
    if (typeof values.mode === 'string') {
      if (!VALID_MODES.has(values.mode)) {
        throw new Error(`Invalid --mode "${values.mode}": expected "explicit" or "auto"`);
      }
      rlsOptions.mode = values.mode as 'explicit' | 'auto';
    }
    if (typeof values['strict-tables'] === 'string') {
      rlsOptions.strictTables = parseCsvList(values['strict-tables']);
    }
    if (typeof values['shared-tables'] === 'string') {
      rlsOptions.sharedTables = parseCsvList(values['shared-tables']);
    }
    if (typeof values['system-tables'] === 'string') {
      rlsOptions.systemOnlyTables = parseCsvList(values['system-tables']);
    }
    if (typeof values['exclude-tables'] === 'string') {
      rlsOptions.excludeTables = parseCsvList(values['exclude-tables']);
    }
    if (typeof values['tenant-table'] === 'string') {
      rlsOptions.tenantTable = parseTenantTable(values['tenant-table']);
    }
    if (values['force-rls'] === true) {
      rlsOptions.forceRls = true;
    }
    if (values['allow-null-parent-tenant'] === true) {
      triggerOptions.allowNullParentTenant = true;
    }
    if (values['protect-parent-tenant-update'] === true) {
      triggerOptions.protectParentTenantUpdate = true;
    }
    if (values['no-cleanup-stale-triggers'] === true) {
      triggerOptions.cleanupStaleTriggers = false;
    }
    if (values['no-run'] === true) {
      triggerOptions.runImmediately = false;
    }
    if (typeof values['error-code'] === 'string') {
      triggerOptions.errorCode = values['error-code'];
    }
    if (typeof values['trigger-prefix'] === 'string') {
      triggerOptions.triggerPrefix = values['trigger-prefix'];
    }

    let sql: string;
    if (target === 'rls') {
      sql = generateRlsSql(rlsOptions);
    } else if (target === 'triggers') {
      sql = generateCrossTenantTriggerSql(triggerOptions);
    } else {
      sql = `${generateRlsSql(rlsOptions)}\n${generateCrossTenantTriggerSql(triggerOptions)}`;
    }

    if (typeof values.out === 'string') {
      if (values.out.trim() === '') {
        throw new Error('Invalid --out path: must be a non-empty file path');
      }
      const outPath = resolve(values.out);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, sql, 'utf8');
      return { exitCode: 0, stdout: '', stderr: '' };
    }

    return { exitCode: 0, stdout: sql, stderr: '' };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      exitCode: 1,
      stdout: '',
      stderr: `Error: ${message}\n`,
    };
  }
}

if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
  const result = runCli(process.argv.slice(2));
  if (result.stdout.length > 0) {
    process.stdout.write(result.stdout);
  }
  if (result.stderr.length > 0) {
    process.stderr.write(result.stderr);
  }
  process.exitCode = result.exitCode;
}
