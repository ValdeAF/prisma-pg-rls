# prisma-pg-rls

**Defense-in-depth multi-tenant Row-Level Security (RLS) for Prisma and PostgreSQL.**

Most "Prisma + RLS" guides only wrap top-level queries in a `set_config` transaction. In production, that leaves two major isolation leaks:
1. **Nested writes bypass top-level filters:** `create`, `connect`, and `upsert` inside nested relations can slip past naive `$allOperations` middleware.
2. **Postgres foreign keys bypass RLS:** Standard foreign-key checks run as the table owner, allowing Tenant A to link a record to Tenant B's primary key ID.

`prisma-pg-rls` closes both gaps with a lightweight, dependency-free 3-layer defense extracted from a production multi-tenant SaaS:

- **Connection-pool-safe tenant context (`tenantContext.ts`):** Uses Node's `AsyncLocalStorage` (`runAsTenant` / `runAsSystem`) paired with transaction-scoped `set_config('app.tenant_id', ..., true)` so pooled connections never leak state across requests.
- **DMMF nested-write scoping (`createTenantPrisma.ts`):** Recursively walks Prisma's DMMF across nested `create`, `update`, and `connect` operations to enforce tenant ownership at the ORM layer—compatible with Prisma 5, 6, 7, and 8 driver adapters.
- **Startup & CI RLS verification (`rlsCheck.ts`):** Queries `pg_class` and `pg_policies` at boot to verify every tenant table has `ROW LEVEL SECURITY` enabled and that your app role does not have `BYPASSRLS`.
- **Cross-tenant foreign-key triggers (`cross_tenant_triggers.sql`):** Catalog-driven PL/pgSQL trigger generator (`ensure_cross_tenant_triggers()`) that rejects cross-tenant foreign-key references at the database level.
