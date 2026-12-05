/** Minimal raw-SQL interface satisfied by PrismaClient and Prisma transaction clients. */
export interface Queryable {
    $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
}

/** Current database role metadata from `pg_catalog.pg_roles`. */
export interface AppRole {
    u: string;
    rolsuper: boolean;
    rolbypassrls: boolean;
}

/** Row returned by `loadTenantPolicies` describing a tenant-scoped table and its policies. */
export interface PolicyRow {
    t: string;
    p: string | null;
    cmd: string | null;
    permissive: string | null;
    q: boolean;
    w: boolean;
    qual: string | null;
    withCheck: string | null;
}

/** Single-column foreign key between two tenant-scoped tables lacking a cross-tenant trigger. */
export interface MissingTriggerRow {
    childTable: string;
    fkColumn: string;
    parentSchema: string;
    parentTable: string;
    constraintName: string;
}

/** Configuration options for RLS catalog inspection and startup assertions. */
export interface RlsCheckOptions {
    /** Postgres schema to inspect (default: `'public'`). */
    schema?: string;
    /** Tenant discriminator column name (default: `'tenantId'`). */
    tenantColumn?: string;
    /** Tables permitted to have row-level security disabled (default: `DEFAULT_ALLOWLIST_TABLES`). */
    allowlistTables?: ReadonlySet<string>;
    /** Require `FORCE ROW LEVEL SECURITY` in addition to `ENABLE ROW LEVEL SECURITY` (default: `false`). */
    requireForceRls?: boolean;
    /** Verify that every table with `tenantColumn` has at least one non-trivial RLS policy (default: `false`). */
    requirePolicies?: boolean;
    /** Prefix used by cross-tenant FK triggers (default: `'CrossTenant_'`). */
    triggerPrefix?: string;
    /** Remediation hint appended to role/ownership failure messages. */
    fixHint?: string;
    /** Invoked before sleeping between transient connection retries in `assertRlsAtStartup`. */
    onRetry?: (attempt: number, error: string) => void;
    /** Maximum connection attempts in `assertRlsAtStartup` (default: `5`). */
    maxAttempts?: number;
    /** Initial exponential backoff delay in milliseconds (default: `1000`). */
    baseDelayMs?: number;
    /** Maximum backoff delay cap in milliseconds (default: `10_000`). */
    maxDelayMs?: number;
    /** If `true`, `assertRlsAtStartup` logs and calls `process.exit(1)` instead of throwing (default: `false`). */
    exitOnFail?: boolean;
}

/** Result of inspecting the database connection's RLS posture. */
export interface RlsInspectionResult {
    role: string;
    problems: string[];
}

/** Default tables allowed to leave row-level security disabled. */
export const DEFAULT_ALLOWLIST_TABLES: ReadonlySet<string> = new Set(['_prisma_migrations']);

const DEFAULT_SCHEMA = 'public';
const DEFAULT_TENANT_COLUMN = 'tenantId';
const DEFAULT_TRIGGER_PREFIX = 'CrossTenant_';
const DEFAULT_FIX_HINT =
    'DATABASE_URL must use a non-superuser, NOBYPASSRLS role that does not own tables';
const OWNED_SHOWN = 10;

/** Loads the `current_user` role and its superuser / `BYPASSRLS` flags. */
export const loadRole = async (db: Queryable): Promise<AppRole> => {
    const rows = await db.$queryRawUnsafe<AppRole[]>(
        'SELECT current_user AS u, r.rolsuper, r.rolbypassrls FROM pg_catalog.pg_roles r WHERE r.rolname = current_user',
    );
    const role = rows[0];
    if (!role) {
        throw new Error('Could not resolve current_user in pg_catalog.pg_roles');
    }
    return role;
};

/**
 * Lists base/partitioned tables in `schema` with RLS disabled (or without `FORCE ROW LEVEL SECURITY`
 * when `requireForceRls` is true), excluding `allowlistTables`.
 */
export const loadTablesWithoutRls = async (
    db: Queryable,
    options?: Pick<RlsCheckOptions, 'schema' | 'allowlistTables' | 'requireForceRls'>,
): Promise<string[]> => {
    const schema = options?.schema ?? DEFAULT_SCHEMA;
    const allowlist = options?.allowlistTables ?? DEFAULT_ALLOWLIST_TABLES;
    const requireForceRls = options?.requireForceRls ?? false;

    const rows = await db.$queryRawUnsafe<{ relname: string }[]>(
        `SELECT c.relname
         FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1
           AND c.relkind IN ('r', 'p')
           AND (NOT c.relrowsecurity OR ($2::boolean AND NOT c.relforcerowsecurity))
         ORDER BY c.relname`,
        schema,
        requireForceRls,
    );

    return rows.map((r) => r.relname).filter((t) => !allowlist.has(t));
};

/**
 * Lists tables in `schema` owned by `current_user`, directly or via role membership
 * (Postgres bypasses non-forced RLS for table owners).
 */
export const loadOwnedTables = async (
    db: Queryable,
    options?: Pick<RlsCheckOptions, 'schema'>,
): Promise<string[]> => {
    const schema = options?.schema ?? DEFAULT_SCHEMA;

    const rows = await db.$queryRawUnsafe<{ relname: string }[]>(
        `SELECT c.relname
         FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1
           AND c.relkind IN ('r', 'p')
           AND (pg_has_role(current_user, c.relowner, 'USAGE') OR pg_has_role(current_user, c.relowner, 'MEMBER'))
         ORDER BY c.relname`,
        schema,
    );

    return rows.map((r) => r.relname);
};

/**
 * Lists every table in `schema` carrying `tenantColumn` along with its `pg_policies` entries
 * (`p = null` when a table has no policies).
 */
export const loadTenantPolicies = (
    db: Queryable,
    options?: Pick<RlsCheckOptions, 'schema' | 'tenantColumn'>,
): Promise<PolicyRow[]> => {
    const schema = options?.schema ?? DEFAULT_SCHEMA;
    const tenantColumn = options?.tenantColumn ?? DEFAULT_TENANT_COLUMN;

    return db.$queryRawUnsafe<PolicyRow[]>(
        `SELECT c.relname AS t,
                p.policyname AS p,
                p.cmd AS cmd,
                p.permissive AS permissive,
                p.qual IS NOT NULL AS q,
                p.with_check IS NOT NULL AS w,
                p.qual AS qual,
                p.with_check AS "withCheck"
         FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
           AND a.attname = $2
           AND a.attnum > 0
           AND NOT a.attisdropped
         LEFT JOIN pg_catalog.pg_policies p ON p.schemaname = n.nspname AND p.tablename = c.relname
         WHERE n.nspname = $1
           AND c.relkind IN ('r', 'p')
         ORDER BY c.relname, p.policyname`,
        schema,
        tenantColumn,
    );
};

/**
 * Lists single-column foreign keys between two tables that both carry `tenantColumn`
 * but lack a matching cross-tenant integrity trigger.
 */
export const loadMissingCrossTenantTriggers = (
    db: Queryable,
    options?: Pick<RlsCheckOptions, 'schema' | 'tenantColumn' | 'triggerPrefix'>,
): Promise<MissingTriggerRow[]> => {
    const schema = options?.schema ?? DEFAULT_SCHEMA;
    const tenantColumn = options?.tenantColumn ?? DEFAULT_TENANT_COLUMN;
    const triggerPrefix = options?.triggerPrefix ?? DEFAULT_TRIGGER_PREFIX;

    return db.$queryRawUnsafe<MissingTriggerRow[]>(
        `SELECT cl.relname AS "childTable",
                a.attname AS "fkColumn",
                pns.nspname AS "parentSchema",
                pl.relname AS "parentTable",
                c.conname AS "constraintName"
         FROM pg_catalog.pg_constraint c
         JOIN pg_catalog.pg_class cl ON cl.oid = c.conrelid
         JOIN pg_catalog.pg_namespace ns ON ns.oid = cl.relnamespace
         JOIN pg_catalog.pg_class pl ON pl.oid = c.confrelid
         JOIN pg_catalog.pg_namespace pns ON pns.oid = pl.relnamespace
         JOIN pg_catalog.pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
         WHERE c.contype = 'f'
           AND c.conparentid = 0
           AND ns.nspname = $1
           AND cardinality(c.conkey) = 1
           AND a.attname <> $2
           AND EXISTS (
               SELECT 1
               FROM pg_catalog.pg_attribute x
               WHERE x.attrelid = c.conrelid
                 AND x.attname = $2
                 AND x.attnum > 0
                 AND NOT x.attisdropped
           )
           AND EXISTS (
               SELECT 1
               FROM pg_catalog.pg_attribute x
               WHERE x.attrelid = c.confrelid
                 AND x.attname = $2
                 AND x.attnum > 0
                 AND NOT x.attisdropped
           )
           AND NOT EXISTS (
               SELECT 1
               FROM pg_catalog.pg_trigger tg
               WHERE tg.tgrelid = c.conrelid
                 AND NOT tg.tgisinternal
                 AND left(tg.tgname, char_length($3)) = $3
                 AND (
                     tg.tgname = $3 || cl.relname || '_' || a.attname
                     OR right(tg.tgname, 9) = '_' || substr(md5(cl.relname || '.' || a.attname || '.' || c.conname), 1, 8)
                 )
           )
         ORDER BY cl.relname, a.attname, c.conname`,
        schema,
        tenantColumn,
        triggerPrefix,
    );
};

/**
 * Inspects the current connection's role privileges, table ownership, RLS flags,
 * and optionally RLS policies. Returns `{ role, problems }`; an empty `problems` array means safe to serve.
 */
export const inspectRls = async (
    db: Queryable,
    options?: RlsCheckOptions,
): Promise<RlsInspectionResult> => {
    const schema = options?.schema ?? DEFAULT_SCHEMA;
    const fixHint = options?.fixHint ?? DEFAULT_FIX_HINT;
    const requireForceRls = options?.requireForceRls ?? false;

    const role = await loadRole(db);
    const owned = await loadOwnedTables(db, { schema });
    const open = await loadTablesWithoutRls(db, {
        schema,
        allowlistTables: options?.allowlistTables,
        requireForceRls,
    });

    const reasons: string[] = [];
    if (role.rolsuper) {
        reasons.push('is a superuser');
    }
    if (role.rolbypassrls) {
        reasons.push('has BYPASSRLS');
    }
    if (owned.length > 0) {
        const rest = owned.length > OWNED_SHOWN ? ` (+${owned.length - OWNED_SHOWN} more)` : '';
        reasons.push(
            `owns, directly or by membership, ${owned.length} ${schema} table(s): ${owned.slice(0, OWNED_SHOWN).join(', ')}${rest}`,
        );
    }

    const problems: string[] = [];
    if (reasons.length > 0) {
        problems.push(
            `Role "${role.u}" ${reasons.join('; ')}, so row security is skipped for it. Fix: ${fixHint}.`,
        );
    }

    if (open.length > 0) {
        const requirement = requireForceRls
            ? 'Row security (with FORCE ROW LEVEL SECURITY)'
            : 'Row security';
        problems.push(
            `${requirement} is off on ${schema} table(s) ${open.join(', ')}. Fix: enable RLS and add a policy in a migration.`,
        );
    }

    if (options?.requirePolicies) {
        const policies = await loadTenantPolicies(db, {
            schema,
            tenantColumn: options.tenantColumn,
        });

        const tablesWithoutPolicies = [
            ...new Set(policies.filter((row) => row.p === null).map((row) => row.t)),
        ];
        if (tablesWithoutPolicies.length > 0) {
            problems.push(
                `No RLS policy defined on ${schema} table(s) ${tablesWithoutPolicies.join(', ')}. Fix: add tenant isolation policies in a migration.`,
            );
        }

        for (const row of policies) {
            if (row.p === null) {
                continue;
            }
            const isPermissive =
                row.permissive === null || row.permissive.toUpperCase() === 'PERMISSIVE';
            const trimmedQual = row.qual?.trim();
            if (isPermissive && (trimmedQual === 'true' || trimmedQual === '(true)')) {
                problems.push(
                    `Permissive policy "${row.p}" on ${schema}."${row.t}" has an unrestricted USING (${trimmedQual}) clause.`,
                );
            }
        }
    }

    return { role: role.u, problems };
};

const failStartup = (message: string, exitOnFail: boolean): never => {
    if (exitOnFail) {
        console.error(message);
        process.exit(1);
    }
    throw new Error(message);
};

/**
 * Verifies row-level security at application startup.
 * Retries transient database connection/query errors with exponential backoff up to `maxAttempts`.
 * Fails immediately without retrying when `inspectRls` reports configuration problems.
 */
export const assertRlsAtStartup = async (
    db: Queryable,
    options?: RlsCheckOptions,
): Promise<RlsInspectionResult> => {
    const maxAttempts = Math.max(1, options?.maxAttempts ?? 5);
    const baseDelayMs = options?.baseDelayMs ?? 1000;
    const maxDelayMs = options?.maxDelayMs ?? 10_000;
    const exitOnFail = options?.exitOnFail ?? false;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        let result: RlsInspectionResult;
        try {
            result = await inspectRls(db, options);
        } catch (err) {
            const error = err instanceof Error ? err.message : String(err);
            if (attempt >= maxAttempts) {
                failStartup(
                    `RLS startup check could not run after ${attempt} attempt(s): ${error}`,
                    exitOnFail,
                );
            }
            options?.onRetry?.(attempt, error);
            const delayMs = Math.min(baseDelayMs * 2 ** (attempt - 1), maxDelayMs);
            await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
            continue;
        }

        if (result.problems.length > 0) {
            failStartup(
                `RLS startup check failed for role "${result.role}": ${result.problems.join('; ')}`,
                exitOnFail,
            );
        }

        return result;
    }

    /* c8 ignore next */
    throw new Error('Unreachable');
};
