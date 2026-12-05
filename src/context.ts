import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Ambient tenant/system scope stored in AsyncLocalStorage for the duration of a request or task.
 */
export interface TenantContext<TId extends string | number = string | number> {
    /** Tenant every tenant-scoped model query is restricted to. */
    tenantId?: TId;
    /** When true, the Prisma extension and Postgres RLS allow cross-tenant system access. */
    system?: boolean;
}

/**
 * Runtime type guard validating that a tenant identifier is a finite number
 * (including `0`) or a non-empty, non-whitespace-only string.
 */
export const isValidTenantId = (id: unknown): id is string | number =>
    (typeof id === 'number' && Number.isFinite(id)) ||
    (typeof id === 'string' && id.trim().length > 0);

const storage = new AsyncLocalStorage<TenantContext<string | number>>();

/**
 * Executes `fn` within an isolated shallow copy of `ctx`.
 *
 * Prisma queries (`PrismaPromise`) are lazy and only begin executing when awaited or `.then()`-chained.
 * Wrapping thenable return values with `Promise.resolve(result)` starts execution synchronously inside
 * `storage.run` before the AsyncLocalStorage context exits.
 *
 * Because `Promise.resolve()` starts lazy `PrismaPromise`s eagerly, callers batching queries
 * should use `tenantBatch` / `tenantTransaction` rather than `prisma.$transaction([runAsTenant(...)])`.
 */
const run = <T, TId extends string | number>(ctx: TenantContext<TId>, fn: () => T): T =>
    storage.run({ ...ctx }, () => {
        const result = fn();
        const isThenable =
            result !== null &&
            (typeof result === 'object' || typeof result === 'function') &&
            typeof (result as unknown as { then?: unknown }).then === 'function';
        return (isThenable ? Promise.resolve(result) : result) as T;
    });

/** Returns the active `TenantContext`, or `undefined` if called outside any context. */
export const getContext = <TId extends string | number = string | number>():
    | TenantContext<TId>
    | undefined => storage.getStore() as TenantContext<TId> | undefined;

/** Runs `fn` with the given `TenantContext` (shallow-copied to prevent external mutation). */
export const runWithContext = <T, TId extends string | number = string | number>(
    ctx: TenantContext<TId>,
    fn: () => T,
): T => run(ctx, fn);

/**
 * Runs `fn` scoped to a single tenant.
 * Throws if `tenantId` is not a valid finite number or non-empty string.
 */
export const runAsTenant = <T, TId extends string | number = string | number>(
    tenantId: TId,
    fn: () => T,
): T => {
    if (!isValidTenantId(tenantId)) {
        throw new Error('Invalid tenantId provided to runAsTenant');
    }
    return run({ tenantId }, fn);
};

/**
 * Escape hatch: queries inside `fn` run in system mode and are NOT tenant-scoped.
 * Only for trusted system code that must operate across tenants (startup tasks, scripts).
 */
export const runAsSystem = <T>(fn: () => T): T => run({ system: true }, fn);

/**
 * Returns the active tenant ID from context, or throws if missing or invalid.
 */
export const requireTenantId = <TId extends string | number = string | number>(): TId => {
    const tenantId = getContext<TId>()?.tenantId;
    if (!isValidTenantId(tenantId)) {
        throw new Error('No tenant in request context');
    }
    return tenantId;
};
