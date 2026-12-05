# prisma-pg-rls

**Defense-in-depth multi-tenant Row-Level Security (RLS) for Prisma and PostgreSQL.**

Most "Prisma + RLS" guides only wrap top-level queries in a `set_config` transaction. In production, that leaves two major isolation leaks:

1. **Nested writes bypass top-level filters:** `create`, `connect`, `connectOrCreate`, and `upsert` inside nested relations can slip past naive `$allOperations` middleware.
2. **Postgres foreign keys bypass RLS:** Standard foreign-key constraint checks run with table-owner privileges, allowing Tenant A to link a record to Tenant B's primary key ID.

`prisma-pg-rls` closes both gaps with a zero-runtime-dependency 3-layer defense compatible with Prisma 5, 6, 7+, and driver adapters.

---

## 3-Layer Defense

| Layer | Mechanism | What it blocks |
| --- | --- | --- |
| **Layer 1 — ORM** | Prisma `$extends` + DMMF walker + `AsyncLocalStorage` (`createTenantPrisma`, `runAsTenant`) | Unscoped top-level queries and nested `create` / `connect` / `upsert` writes across relations; injects `tenantId` filters and rejects mismatched nested tenant IDs before SQL runs. |
| **Layer 2 — PostgreSQL RLS** | Transaction-scoped `set_config('app.tenant_id', ..., true)` + `NOBYPASSRLS` non-owner role + startup guard (`assertRlsAtStartup`) | Connection-pool cross-talk, raw SQL queries, relation filters (`some`/`every`), and misconfigured DB roles (`SUPERUSER`, `BYPASSRLS`, table ownership, or missing RLS policies). |
| **Layer 3 — Cross-Tenant FK Triggers** | Catalog-driven `CrossTenant_*` `AFTER INSERT OR UPDATE` triggers raising `ERRCODE = 'KT001'` | Cross-tenant foreign-key references that bypass RLS. Because `CrossTenant_*` sorts alphabetically before `RI_ConstraintTrigger_*`, missing parents and cross-tenant parents fail identically (anti-oracle). |

---

## Quickstart

### 1. Generate and apply PostgreSQL RLS + Trigger SQL

```bash
npx prisma-pg-rls sql --role app_user --id-type uuid --out prisma/migrations/0001_rls/migration.sql
```

Apply the SQL in your migration (as your schema owner / admin role), then enable login and set the `app_user` password at deployment startup rather than in migration files.

### 2. Wire Prisma & verify RLS at boot

```ts
import { Prisma, PrismaClient } from '@prisma/client';
import {
  assertRlsAtStartup,
  createTenantPrisma,
  runAsSystem,
  runAsTenant,
} from 'prisma-pg-rls';

const baseClient = new PrismaClient(); // Connected as non-owner `app_user`
await assertRlsAtStartup(baseClient);

export const { prisma, prismaSystem, tenantTransaction, tenantBatch } =
  createTenantPrisma(baseClient, {
    dmmf: Prisma.dmmf,
    rootModels: ['Project', 'Task'],
  });

// Scope a request via AsyncLocalStorage
const projects = await runAsTenant(tenantId, () => prisma.project.findMany());

// Interactive transaction (sets local GUCs once at tx start)
const created = await runAsTenant(tenantId, () =>
  tenantTransaction((tx) => tx.project.create({ data: { name: 'Alpha' } })),
);

// Batch transaction (sets local GUCs as the first statement in the batch)
const [list, count] = await runAsTenant(tenantId, () =>
  tenantBatch([prisma.project.findMany(), prisma.project.count()]),
);

// Trusted cross-tenant system task
const allProjects = await runAsSystem(() => prismaSystem.project.findMany());
```

---

## Prisma Compatibility

| Prisma Version | Status | Notes |
| --- | --- | --- |
| **Prisma 5 (`5.22.0`)** | Full 3-layer support | Verified live against PostgreSQL 16 in CI using `Prisma.dmmf`. |
| **Prisma 6 (`6.19.3`)** | Full 3-layer support | Verified live against PostgreSQL 16 using `Prisma.dmmf`. |
| **Prisma 7 (`7.10.1` + `@prisma/adapter-pg`)** | Full 3-layer support | Verified live against PostgreSQL 16 in CI; supports Prisma 7's stripped `Prisma.dmmf` via `_runtimeDataModel` or `@prisma/internals` `getDMMF()`. |
| **Prisma 8 RC (`@prisma/orm-postgres`)** | Layer 2 & 3 only | Prisma 8 is a ground-up contract-based ORM rewrite without `@prisma/client` or `$extends`. Layer 2/3 SQL (`generateRlsSql`, `generateCrossTenantTriggerSql`, CLI), `rlsCheck`, and `context` remain ORM-agnostic, while `createTenantPrisma` targets `@prisma/client` 5, 6, and 7. |

---

## Prisma 5/6 vs. Prisma 7+ & Custom Context

### Prisma 5 and 6

Pass `Prisma.dmmf` directly from `@prisma/client`:

```ts
import { Prisma, PrismaClient } from '@prisma/client';
import { createTenantPrisma } from 'prisma-pg-rls';

const baseClient = new PrismaClient();
const { prisma } = createTenantPrisma(baseClient, {
  dmmf: Prisma.dmmf,
  rootModels: ['Project', 'Task'],
});
```

### Prisma 7+

Prisma 7 removes `Prisma.dmmf` from the generated client runtime. Pass `_runtimeDataModel` from your client instance, or load the DMMF at build/boot time via `@prisma/internals`:

```ts
import { PrismaClient } from './generated/prisma/client';
import { createTenantPrisma, type DmmfInput } from 'prisma-pg-rls';

const baseClient = new PrismaClient({ adapter });

const { prisma } = createTenantPrisma(baseClient, {
  // Option A: Prisma's internal runtime data model
  dmmf: (baseClient as unknown as { _runtimeDataModel: DmmfInput })._runtimeDataModel,
  rootModels: ['Project', 'Task'],
  // Optional: set `tenantReferenceField` if your Tenant PK is not named `id`
  // (Prisma 7 `_runtimeDataModel` omits `relationToFields` on relation fields)
  tenantReferenceField: 'id',
});
```

> **Note:** In Prisma 7, `_runtimeDataModel` omits `relationToFields` on relation fields. If your `Tenant` primary key is named something other than `'id'`, pass `tenantReferenceField?: string` in `createTenantPrisma` options so checked `connect` inputs target the right key.

Or using `@prisma/internals`:

```ts
import { getDMMF } from '@prisma/internals';
import { readFileSync } from 'node:fs';
import { createTenantPrisma } from 'prisma-pg-rls';

const dmmf = await getDMMF({
  datamodel: readFileSync('prisma/schema.prisma', 'utf8'),
});

const { prisma } = createTenantPrisma(baseClient, {
  dmmf,
  rootModels: ['Project', 'Task'],
});
```

### Custom `getContext` (Integrating an Existing `AsyncLocalStorage`)

If your application already maintains a request-scoped `AsyncLocalStorage` (e.g., with `userId`, `grants`, or trace metadata), plug it into `createTenantPrisma` via `getContext`:

```ts
import { AsyncLocalStorage } from 'node:async_hooks';
import { Prisma, PrismaClient } from '@prisma/client';
import { createTenantPrisma, type TenantContext } from 'prisma-pg-rls';

interface RequestContext extends TenantContext<string> {
  userId: string;
  grants: string[];
}

export const requestStorage = new AsyncLocalStorage<RequestContext>();

const baseClient = new PrismaClient();
export const { prisma, tenantTransaction, tenantBatch } = createTenantPrisma(
  baseClient,
  {
    dmmf: Prisma.dmmf,
    rootModels: ['Project', 'Task'],
    getContext: () => requestStorage.getStore(),
  },
);
```

---

## CLI Reference

```text
npx prisma-pg-rls sql [all|rls|triggers] [options]
```

Targets:
- `all` (default) — Emit both RLS setup SQL and cross-tenant FK trigger SQL.
- `rls` — Emit PostgreSQL role, privileges, and RLS policy SQL only.
- `triggers` — Emit `check_same_tenant_ref()` and `ensure_cross_tenant_triggers()` SQL only.

Key options:

| Flag | Default | Description |
| --- | --- | --- |
| `--role <name>` | `app_user` | Application PostgreSQL role (`NOLOGIN`, `NOBYPASSRLS`). |
| `--for-role <name>` | — | Migrator role used in `ALTER DEFAULT PRIVILEGES FOR ROLE`. |
| `--no-role` | `false` | Skip role creation and privilege grants. |
| `--id-type <type>` | `int` | Tenant ID SQL type: `int`, `bigint`, `text`, or `uuid`. |
| `--schema <name>` | `public` | Target PostgreSQL schema. |
| `--tenant-column <name>` | `tenantId` | Tenant discriminator column name. |
| `--mode <mode>` | auto-inferred | `explicit` (from table flags) or `auto` (introspects schema). |
| `--strict-tables <t1,t2,...>` | — | Comma-separated strict tenant-scoped tables. |
| `--shared-tables <t1,t2,...>` | — | Comma-separated shared/nullable tenant tables. |
| `--system-tables <t1,t2,...>` | — | Comma-separated system-only tables. |
| `--exclude-tables <t1,t2,...>` | `_prisma_migrations` | Tables excluded in `auto` mode. |
| `--tenant-table <Table[:idCol]>` | — | Tenant root table (optional `:idCol`, default `id`). |
| `--force-rls` | `false` | Also emit `ALTER TABLE ... FORCE ROW LEVEL SECURITY`. |
| `--allow-null-parent-tenant` | `false` | Allow child FKs to reference parent rows with `NULL` tenant. |
| `--protect-parent-tenant-update` | `false` | Attach `BEFORE UPDATE` immutability triggers on referenced parents. |
| `--pg-tenant-setting <guc>` | `app.tenant_id` | PostgreSQL GUC for tenant ID. |
| `--pg-system-setting <guc>` | `app.system` | PostgreSQL GUC for system bypass mode. |
| `--error-code <code5>` | `KT001` | 5-char SQLSTATE code raised by cross-tenant triggers. |
| `--trigger-prefix <prefix>` | `CrossTenant_` | Trigger prefix sorting before `RI_ConstraintTrigger_`. |
| `--out <path>` | stdout | Write generated SQL to a file instead of stdout. |

Run `npx prisma-pg-rls --help` for the full list (`--no-cleanup-stale-triggers`, `--no-run`, `-v, --version`).

---

## Production & PostgreSQL Caveats

- **Never hardcode the `app_user` password in migrations.** The generated SQL creates the role with `NOLOGIN`. Enable login and rotate the password at deployment/container startup from your secret store:
  ```sql
  ALTER ROLE app_user LOGIN PASSWORD '<from-secret-store>';
  ```
- **Use `--for-role <migrator>` when another role creates tables.** `ALTER DEFAULT PRIVILEGES` only applies to future tables created by the executing role unless `FOR ROLE <migrator>` is specified.
- **PostgreSQL 15+ views execute as the view owner by default.** Always define application views with `WITH (security_invoker = true)` so RLS policies evaluate against `app_user`.
- **Layer 2 RLS is mandatory.** Layer 1 scopes top-level `where` clauses and nested writes (`create`/`update`/`connect`/`upsert`), but does not rewrite `include`, `select`, or relation filters (`some`/`every`/`none`). Layer 2 PostgreSQL RLS enforces tenant isolation across every query path.
- **Drop dependent `CrossTenant_*` triggers before dropping an FK column.** PostgreSQL refuses to drop a column referenced in a trigger's `UPDATE OF` or `WHEN` clause. Drop the `CrossTenant_*` trigger in your migration before dropping/renaming the FK column, then run `SELECT <schema>.ensure_cross_tenant_triggers();` afterward.
- **Use `tenantBatch` instead of `prisma.$transaction([runAsTenant(...)])`.** `runAsTenant` wraps thenables with `Promise.resolve()` so lazy `PrismaPromise`s start executing synchronously while the `AsyncLocalStorage` frame is active. Passing `runAsTenant(...)` calls into `prisma.$transaction([...])` would evaluate eagerly outside the batch array. Use `tenantBatch([...])` inside `runAsTenant(...)` instead.

---

## Programmatic Exports

- **Context (`AsyncLocalStorage`)**: `getContext`, `runWithContext`, `runAsTenant`, `runAsSystem`, `requireTenantId`, `isValidTenantId`, `TenantContext`
- **Prisma Extension**: `createTenantPrisma`, `DmmfField`, `DmmfModel`, `DmmfInput`, `PrismaClientLike`, `ScopedTx`, `InteractiveTxOptions`, `BatchTxOptions`, `TenantPrismaOptions`, `TenantPrismaResult`
- **Startup & Catalog Checks**: `assertRlsAtStartup`, `inspectRls`, `loadRole`, `loadTablesWithoutRls`, `loadOwnedTables`, `loadTenantPolicies`, `loadMissingCrossTenantTriggers`, `DEFAULT_ALLOWLIST_TABLES`, `Queryable`, `AppRole`, `PolicyRow`, `MissingTriggerRow`, `RlsCheckOptions`, `RlsInspectionResult`
- **SQL Generators**: `generateRlsSql`, `generateCrossTenantTriggerSql`, `PgIdType`, `TenantTableRlsOption`, `RlsSqlOptions`, `CrossTenantTriggerSqlOptions`

---

## Docker-First Local Development & Testing

```bash
# 1. Start PostgreSQL 16 (port 5433 on host, 5432 inside compose network)
docker compose up -d postgres

# 2. Install dependencies inside the dev container
docker compose run --rm dev npm install

# 3. Generate Prisma test client, build, and run unit + integration tests
docker compose run --rm dev npm run db:generate
docker compose run --rm dev npm run build
docker compose run --rm dev npm test

# 4. Run live Prisma version compatibility tests (e.g. 5.22.0 or 7.10.1)
docker compose run --rm dev npm run test:compat -- 7.10.1
docker compose run --rm dev npm run test:compat -- 5.22.0
```

To run the commands directly on your host against the Compose Postgres container:

```bash
npm run db:generate
npm run build
DATABASE_URL_ADMIN=postgresql://postgres:postgres@localhost:5433/prisma_rls_test \
DATABASE_URL_APP=postgresql://app_user:app_password@localhost:5433/prisma_rls_test \
DATABASE_URL=postgresql://postgres:postgres@localhost:5433/prisma_rls_test \
npm test
```
