# `prisma-pg-rls` Extraction & Implementation Plan

> **Purpose:** Decouple the 5 copied seed files (`tenantContext.ts`, `index.ts`, `rlsCheck.ts`, `migration_rls.sql`, `migration_cross_tenant_triggers.sql`) into a zero-domain-lock-in, production-grade npm package supporting Prisma 5, 6, and 7+ with `number` or `string` (UUID/CUID) tenant IDs.

---

## 1. Target Repository Layout

```text
prisma-pg-rls/
├── package.json
├── tsconfig.json
├── tsup.config.ts
├── docker-compose.yml              # Isolated Postgres 16 (port 5433) for tests
├── src/
│   ├── index.ts                    # Public exports
│   ├── context.ts                  # Refactored from tenantContext.ts
│   ├── extension.ts                # Refactored from index.ts (createTenantPrisma + tx helpers)
│   ├── rlsCheck.ts                 # Refactored from rlsCheck.ts (startup & CI verification)
│   ├── sql.ts                      # Parameterized SQL generators
│   └── cli.ts                      # Optional `npx prisma-pg-rls sql` emitter
├── sql/
│   ├── rls-setup.sql               # Reference template from migration_rls.sql
│   └── cross-tenant-triggers.sql   # Reference template from migration_cross_tenant_triggers.sql
├── test/
│   ├── prisma/
│   │   └── schema.prisma           # Minimal multi-tenant test schema
│   ├── setup.ts                    # Pushes schema, applies SQL, creates NOBYPASSRLS role
│   ├── rls.integration.test.ts
│   ├── nested-writes.test.ts
│   └── triggers.test.ts
├── README.md
└── LICENSE
```

---

## 2. Public API & TypeScript Interfaces

```ts
export interface TenantContext<TId extends string | number = string | number> {
  tenantId?: TId;
  system?: boolean;
}

export interface TenantPrismaOptions<TId extends string | number = string | number> {
  /** Pass `Prisma.dmmf` (Prisma 5/6) or generated DMMF (Prisma 7+). */
  dmmf: { datamodel: { models: readonly DmmfModel[] } };
  /** Model names that carry the tenant column and must be scoped. */
  rootModels: ReadonlySet<string> | readonly string[];
  /** Column name on tenant-scoped tables (default: 'tenantId'). */
  tenantColumn?: string;
  /** Prisma relation field name pointing to the Tenant model (default: 'tenant'). */
  tenantRelation?: string;
  /** Postgres GUC for tenant ID (default: 'app.tenant_id'). */
  pgTenantSetting?: string;
  /** Postgres GUC for system bypass mode (default: 'app.system'). */
  pgSystemSetting?: string;
  /** Custom context reader (defaults to built-in AsyncLocalStorage). */
  getContext?: () => TenantContext<TId> | undefined;
}

export interface RlsCheckOptions {
  schema?: string;                         // default: 'public'
  tenantColumn?: string;                   // default: 'tenantId'
  allowlistTables?: ReadonlySet<string>;   // default: new Set(['_prisma_migrations'])
  fixHint?: string;
  onRetry?: (attempt: number, error: string) => void;
}
```

### Public Exports (`src/index.ts`)
- **Context:** `getContext`, `runWithContext`, `runAsTenant`, `runAsSystem`, `requireTenantId`
- **Extension:** `createTenantPrisma(client, options)` returning `{ prisma, prismaSystem, tenantTransaction, tenantBatch }`
- **Verification:** `inspectRls`, `assertRlsAtStartup`, `loadRole`, `loadTablesWithoutRls`, `loadOwnedTables`, `loadTenantPolicies`
- **SQL Generators:** `generateRlsSql(options)`, `generateCrossTenantTriggerSql(options)`

---

## 3. File-by-File Refactoring Checklist

### A. `tenantContext.ts` → `src/context.ts`
- **Remove:** `floorId`, `pwChange`, `nameMissing`, `emailBlocked`, `grants`, and the `../access/grants` import.
- **Keep:** `AsyncLocalStorage<TenantContext>`, the `Promise.resolve(result)` wrapper inside `run()` (ensures lazy Prisma queries execute inside the async context), `getContext`, `runWithContext`, `runAsTenant`, `runAsSystem`, `requireTenantId`.
- **Generalize:** Parameterize `tenantId` as `TId extends string | number = string | number`.

### B. `index.ts` → `src/extension.ts`
- **Remove:** `ROOT_MODELS`, `NON_ROOT_TENANT_MODELS`, `config` (JWT/bcrypt), `globalForPrisma`, `__tenantExtensionStats`, and the hardcoded `new PrismaClient()` singleton.
- **Keep & Parameterize:**
  - `WHERE_OPS`, `scopeWhere`, `scopeRelation`, `scopeRelations`, `scopeCreate`, `scopeUpdate` — replace `'tenantId'` and `'tenant'` with `tenantColumn` and `tenantRelation`.
  - Support both `number` and `string` `tenantId` values in `scopeCreate` and `currentFlags`.
  - `setFlags`: execute `SELECT set_config($pgTenantSetting, $tenant, true), set_config($pgSystemSetting, $system, true)`.
  - `createTenantPrisma(prismaUnscoped, options)` returning `{ prisma, prismaSystem, tenantTransaction, tenantBatch }`.
  - Preserve the `__internalParams?.transaction` check so `tenantTransaction` and `tenantBatch` do not double-wrap queries.

### C. `rlsCheck.ts` → `src/rlsCheck.ts`
- **Remove:** `import { logger } from './logger'`, `import type { Queryable } from './tenantTables'`, hardcoded `'kollego_app'`, and `set-app-role` references.
- **Define `Queryable` locally** (since `tenantTables.ts` is not part of this package):
  ```ts
  export interface Queryable {
    $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
  }
  ```
- **Keep & Parameterize:**
  - `loadRole`, `loadTablesWithoutRls`, `loadOwnedTables`, `loadTenantPolicies`, `inspectRls`, `assertRlsAtStartup`.
  - Accept `RlsCheckOptions` (`schema`, `tenantColumn`, `allowlistTables`, `fixHint`, `onRetry`).
  - Have `assertRlsAtStartup` throw an `Error` by default (with an optional `exitOnFail` flag) rather than unconditionally calling `process.exit(1)` inside library code.

### D. `migration_rls.sql` & `migration_cross_tenant_triggers.sql` → `src/sql.ts` + `sql/`
- **Parameterize `rls-setup.sql`** covering all 3 policy patterns from `migration_rls.sql`:
  1. **Strict tenant tables (`tenantId NOT NULL`):** `tenant_isolation` (`USING` + `WITH CHECK`).
  2. **Shared/nullable tenant tables (`tenantId NULL` = platform row):** split `SELECT` (allows `IS NULL`) vs `INSERT/UPDATE/DELETE` (tenant-only or `app.system = 'on'`).
  3. **System-only tables (e.g., `SystemConfig`):** `system_only` (`current_setting('app.system', true) = 'on'`).
  - Parameterize role name (default `app_user` instead of `kollego_app`), ID cast type (`int`, `bigint`, `text`, or `uuid`), GUC names (`app.tenant_id`, `app.system`), and `schema` (`public`).
- **Parameterize `cross-tenant-triggers.sql`:**
  - Keep `check_same_tenant_ref()` (`ERRCODE = 'KT001'`) and `ensure_cross_tenant_triggers()` intact; parameterize `schema` and `tenantColumn`.
- **CLI (`src/cli.ts`):**
  - `npx prisma-pg-rls sql --role app_user --id-type uuid` outputs ready-to-apply migration SQL.

> **Handoff Note (`extension.ts`):** `index.ts` relies on Prisma's internal `__internalParams?.transaction` flag to avoid double-wrapping queries inside `tenantTransaction` / `tenantBatch`. Keep `dmmf` structurally typed (`DmmfModel`) rather than importing `Prisma.dmmf` directly so the package compiles cleanly on both Prisma 5/6 and Prisma 7+.

---

## 4. Isolated Test Harness & Integration Tests

Run Postgres 16 in `docker-compose.yml` on **port `5433`** with a dedicated volume (`pg_rls_test_data`) so it stays completely isolated from any other local databases.

### Test Prisma Schema (`test/prisma/schema.prisma`)
- `Tenant` (`id`, `slug`)
- `Project` (`id`, `tenantId`, `name`) — root model
- `Task` (`id`, `tenantId`, `projectId`, `title`) — root model with FK to `Project`
- `AuditLog` (`id`, `tenantId` nullable, `action`) — nullable tenant model (split RLS policy)
- `SystemConfig` (`id`, `key`) — system-only model

### Required Integration Test Cases
1. **Startup Guard (`rlsCheck`):** `inspectRls` fails when connected as superuser/table owner, and passes when connected as the `NOBYPASSRLS` role with RLS enabled on all tables.
2. **Query & Raw SQL Isolation:** `runAsTenant(A, () => prisma.project.findMany())` returns only Tenant A's rows; raw `$queryRaw` inside `tenantTransaction` also sees only Tenant A's rows.
3. **Fail-Closed Context:** Calling `prisma.project.findMany()` outside `runAsTenant` or `runAsSystem` throws.
4. **Nested Writes:** `project.create({ data: { name: 'P1', tasks: { create: [{ title: 'T1' }] } } })` auto-populates `tenantId` on nested `Task`; `connect` targeting another tenant's row fails.
5. **Update Protection:** `update` / `updateMany` strips `tenantId` / `tenant` so rows cannot be moved across tenants.
6. **Cross-Tenant FK Trigger (`KT001`):** `task.create({ data: { title: 'Leak', projectId: tenantBProject.id } })` is rejected by `CrossTenant_Task_projectId` even when passed as a raw scalar ID.
7. **Pool Isolation:** Concurrent `Promise.all([runAsTenant(A, ...), runAsTenant(B, ...)])` never leaks `app.tenant_id` across pooled connections (`set_config(..., true)`).

---

## 5. Packaging, Docs & Publish Checklist

1. **Build (`tsup`):** Dual ESM (`dist/index.mjs`) + CJS (`dist/index.cjs`) + `.d.ts` declarations; list `@prisma/client` as `peerDependencies` (`>=5.0.0`).
2. **README.md:**
   - Explain the **3-layer defense** (Prisma DMMF extension → Postgres `SET LOCAL` + `NOBYPASSRLS` → `CrossTenant_*` FK triggers) and why JS-only RLS or naive `$extends` wrappers leak data.
   - Include a 20-line Quickstart plus Prisma 5/6 (`Prisma.dmmf`) and Prisma 7+ (`dmmf`) examples.
3. **GitHub Actions CI:** Postgres 16 service container → `npm run build` → `npm test` → npm publish on release tag.
