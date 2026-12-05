# prisma-pg-rls
Defense-in-depth multi-tenant Row-Level Security for Prisma &amp; PostgreSQL. Solves nested-write scoping via DMMF traversal, connection-pool-safe SET LOCAL transactions via AsyncLocalStorage, startup/CI RLS policy verification, and cross-tenant foreign-key triggers.
