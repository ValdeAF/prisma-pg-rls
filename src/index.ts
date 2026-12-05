export {
  getContext,
  runWithContext,
  runAsTenant,
  runAsSystem,
  requireTenantId,
  isValidTenantId,
  type TenantContext,
} from './context';

export {
  createTenantPrisma,
  type DmmfField,
  type DmmfModel,
  type DmmfInput,
  type PrismaClientLike,
  type ScopedTx,
  type InteractiveTxOptions,
  type BatchTxOptions,
  type TenantPrismaOptions,
  type TenantPrismaResult,
} from './extension';

export {
  DEFAULT_ALLOWLIST_TABLES,
  loadRole,
  loadTablesWithoutRls,
  loadOwnedTables,
  loadTenantPolicies,
  loadMissingCrossTenantTriggers,
  inspectRls,
  assertRlsAtStartup,
  type Queryable,
  type AppRole,
  type PolicyRow,
  type MissingTriggerRow,
  type RlsCheckOptions,
  type RlsInspectionResult,
} from './rlsCheck';

export {
  generateRlsSql,
  generateCrossTenantTriggerSql,
  type PgIdType,
  type TenantTableRlsOption,
  type RlsSqlOptions,
  type CrossTenantTriggerSqlOptions,
} from './sql';
