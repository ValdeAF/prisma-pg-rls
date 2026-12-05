import { getContext, isValidTenantId, type TenantContext } from './context';

// ─── Structural Prisma DMMF & Client Types (Prisma 5, 6, 7+) ────────────────

export interface DmmfField {
  readonly name: string;
  readonly kind: string;
  readonly type: string;
  readonly isList?: boolean;
  readonly relationName?: string;
  readonly relationFromFields?: readonly string[] | null;
  readonly relationToFields?: readonly string[] | null;
}

export interface DmmfModel {
  readonly name: string;
  readonly fields: readonly DmmfField[];
}

/** Accepts Prisma 5/6 `Prisma.dmmf`, `@prisma/internals` `getDMMF()`, or Prisma 7 `runtimeDataModel`. */
export type DmmfInput =
  | { readonly datamodel: { readonly models: readonly DmmfModel[] } }
  | { readonly models: Readonly<Record<string, { readonly fields: readonly DmmfField[] }>> };

export interface PrismaClientLike {
  $extends: (extension: any) => any;
  $transaction: (...args: any[]) => any;
  $executeRaw: (query: TemplateStringsArray | any, ...values: any[]) => any;
}

export type ScopedTx<TClient> = Omit<
  TClient,
  '$connect' | '$disconnect' | '$on' | '$transaction' | '$use' | '$extends'
>;

export interface InteractiveTxOptions {
  maxWait?: number;
  timeout?: number;
  isolationLevel?: string;
}

export interface BatchTxOptions {
  isolationLevel?: string;
}

export interface TenantPrismaOptions<TId extends string | number = string | number> {
  /** Pass `Prisma.dmmf` (Prisma 5/6) or `runtimeDataModel` / generated DMMF (Prisma 7+). */
  dmmf: DmmfInput;
  /** Model names that carry the tenant column and must be scoped. */
  rootModels: ReadonlySet<string> | readonly string[];
  /** Column name on tenant-scoped tables (default: 'tenantId'). */
  tenantColumn?: string;
  /** Prisma relation field name pointing to the Tenant model (default: 'tenant'). */
  tenantRelation?: string;
  /** Referenced key column on the Tenant model for checked `connect` inputs when DMMF omits `relationToFields` (Prisma 7+). Defaults to DMMF `relationToFields[0]` or `'id'`. */
  tenantReferenceField?: string;
  /** Postgres GUC for tenant ID (default: 'app.tenant_id'). */
  pgTenantSetting?: string;
  /** Postgres GUC for system bypass mode (default: 'app.system'). */
  pgSystemSetting?: string;
  /** Custom context reader (defaults to built-in AsyncLocalStorage `getContext`). */
  getContext?: () => TenantContext<TId> | undefined;
}

export interface TenantPrismaResult<TClient extends PrismaClientLike> {
  prisma: TClient;
  prismaSystem: TClient;
  tenantTransaction: <T>(
    fn: (tx: ScopedTx<TClient>) => Promise<T>,
    options?: InteractiveTxOptions,
  ) => Promise<T>;
  tenantBatch: <T extends readonly PromiseLike<unknown>[]>(
    ops: [...T],
    options?: BatchTxOptions,
  ) => Promise<{ [K in keyof T]: Awaited<T[K]> }>;
}

// ─── Internal Types & Constants ─────────────────────────────────────────────

interface ModelMeta {
  readonly fieldNames: ReadonlySet<string>;
  readonly scalarFieldNames: ReadonlySet<string>;
  readonly relationFields: readonly DmmfField[];
  readonly forwardRelationNames: ReadonlySet<string>;
  readonly tenantRelField: DmmfField | undefined;
  readonly tenantRefField: string;
}

interface ScopeCreateOptions {
  readonly allowChecked: boolean;
  readonly viaRelationName?: string | undefined;
}

interface RlsFlags {
  readonly tenant: string;
  readonly system: 'on' | 'off';
}

interface AllOperationsParams {
  model?: string | undefined;
  operation: string;
  args: unknown;
  query: (args: unknown) => Promise<unknown>;
  __internalParams?: { transaction?: unknown } | undefined;
}

const PG_GUC_RE = /^[a-zA-Z_][a-zA-Z0-9_]*\.[a-zA-Z_][a-zA-Z0-9_]*$/;

const SYSTEM_FLAGS: RlsFlags = { tenant: '', system: 'on' };

/**
 * Operations whose `where` is filtered by the tenant column.
 * Since Prisma 5 (`extendedWhereUnique`), unique `where` filters may include
 * non-unique fields, so `{ id, [tenantColumn]: tenantId }` is valid and causes
 * cross-tenant rows to behave as not found.
 */
const WHERE_OPS: ReadonlySet<string> = new Set([
  'findUnique',
  'findUniqueOrThrow',
  'findFirst',
  'findFirstOrThrow',
  'findMany',
  'count',
  'aggregate',
  'groupBy',
  'update',
  'updateMany',
  'updateManyAndReturn',
  'delete',
  'deleteMany',
  'upsert',
]);

const RAW_OPS: ReadonlySet<string> = new Set([
  '$queryRaw',
  '$executeRaw',
  '$queryRawUnsafe',
  '$executeRawUnsafe',
]);

const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v);

const mapOne = (v: unknown, fn: (x: unknown) => unknown): unknown =>
  Array.isArray(v) ? v.map(fn) : fn(v);

const hasValidTenantId = <TId extends string | number>(
  id: TId | undefined,
): id is TId => isValidTenantId(id);

function assertValidTenantId<TId extends string | number>(
  id: TId | undefined,
  model: string,
  operation: string,
): asserts id is TId {
  if (!isValidTenantId(id)) {
    throw new Error(
      `Tenant context missing or invalid: ${model}.${operation} on a tenant-scoped model requires a valid tenantId (use runAsSystem for system code)`,
    );
  }
}

function normalizeDmmf(dmmf: DmmfInput): Map<string, DmmfModel> {
  if (!dmmf || typeof dmmf !== 'object') {
    throw new Error(
      'Invalid dmmf option: expected Prisma.dmmf ({ datamodel: { models } }) or runtimeDataModel ({ models })',
    );
  }

  const modelsMap = new Map<string, DmmfModel>();

  if ('datamodel' in dmmf && dmmf.datamodel && Array.isArray(dmmf.datamodel.models)) {
    for (const model of dmmf.datamodel.models) {
      modelsMap.set(model.name, model);
    }
    return modelsMap;
  }

  if ('models' in dmmf && dmmf.models && typeof dmmf.models === 'object') {
    for (const [name, model] of Object.entries(dmmf.models)) {
      modelsMap.set(name, { name, fields: model.fields });
    }
    return modelsMap;
  }

  throw new Error(
    'Invalid dmmf option: expected Prisma.dmmf ({ datamodel: { models } }) or runtimeDataModel ({ models })',
  );
}

function buildModelMeta(
  modelsMap: ReadonlyMap<string, DmmfModel>,
  tenantRelation: string,
  tenantReferenceField?: string,
): Map<string, ModelMeta> {
  const metaMap = new Map<string, ModelMeta>();

  for (const [name, model] of modelsMap) {
    const fieldNames = new Set<string>();
    const scalarFieldNames = new Set<string>();
    const relationFields: DmmfField[] = [];
    const forwardRelationNames = new Set<string>();
    let tenantRelField: DmmfField | undefined;

    for (const field of model.fields) {
      fieldNames.add(field.name);
      if (field.kind === 'scalar') {
        scalarFieldNames.add(field.name);
      } else if (field.kind === 'object') {
        if (field.name === tenantRelation) {
          tenantRelField = field;
        } else {
          relationFields.push(field);
          if ((field.relationFromFields?.length ?? 0) > 0) {
            forwardRelationNames.add(field.name);
          }
        }
      }
    }

    const tenantRefField =
      tenantReferenceField ?? tenantRelField?.relationToFields?.[0] ?? 'id';

    metaMap.set(name, {
      fieldNames,
      scalarFieldNames,
      relationFields,
      forwardRelationNames,
      tenantRelField,
      tenantRefField,
    });
  }

  return metaMap;
}

function wrapClientTransactions<T extends PrismaClientLike>(
  target: T,
  interactiveFn: <R>(
    fn: (tx: ScopedTx<T>) => Promise<R>,
    options?: InteractiveTxOptions,
  ) => Promise<R>,
  batchFn: <Ops extends readonly PromiseLike<unknown>[]>(
    ops: [...Ops],
    options?: BatchTxOptions,
  ) => Promise<{ [K in keyof Ops]: Awaited<Ops[K]> }>,
): T {
  return new Proxy(target, {
    get(t, prop) {
      if (prop === '$transaction') {
        return (...args: unknown[]) => {
          const [first, second] = args;
          if (typeof first === 'function') {
            return interactiveFn(
              first as (tx: ScopedTx<T>) => Promise<unknown>,
              second as InteractiveTxOptions | undefined,
            );
          }
          if (Array.isArray(first)) {
            return batchFn(
              first as PromiseLike<unknown>[],
              second as BatchTxOptions | undefined,
            );
          }
          return Reflect.apply(t.$transaction, t, args);
        };
      }

      const value: unknown = Reflect.get(t, prop, t);
      if (typeof value === 'function') {
        const desc = Reflect.getOwnPropertyDescriptor(t, prop);
        if (desc && !desc.configurable && desc.writable === false && 'value' in desc) {
          return value;
        }
        return value.bind(t);
      }
      return value;
    },
  });
}

// ─── Main Factory ───────────────────────────────────────────────────────────

export function createTenantPrisma<
  TClient extends PrismaClientLike,
  TId extends string | number = string | number,
>(
  baseClient: TClient,
  options: TenantPrismaOptions<TId>,
): TenantPrismaResult<TClient> {
  const tenantColumn = options.tenantColumn ?? 'tenantId';
  const tenantRelation = options.tenantRelation ?? 'tenant';
  const pgTenantSetting = options.pgTenantSetting ?? 'app.tenant_id';
  const pgSystemSetting = options.pgSystemSetting ?? 'app.system';
  const readContext: () => TenantContext<TId> | undefined =
    options.getContext ?? (getContext as () => TenantContext<TId> | undefined);

  // ── Init-time validation ──
  if (typeof tenantColumn !== 'string' || tenantColumn.trim().length === 0) {
    throw new Error('Invalid tenantColumn option: must be a non-empty string');
  }
  if (typeof tenantRelation !== 'string' || tenantRelation.trim().length === 0) {
    throw new Error('Invalid tenantRelation option: must be a non-empty string');
  }
  if (
    options.tenantReferenceField !== undefined &&
    (typeof options.tenantReferenceField !== 'string' ||
      options.tenantReferenceField.trim().length === 0)
  ) {
    throw new Error(
      'Invalid tenantReferenceField option: must be a non-empty string',
    );
  }
  if (!PG_GUC_RE.test(pgTenantSetting)) {
    throw new Error(
      `Invalid pgTenantSetting "${pgTenantSetting}": must be a qualified Postgres GUC name matching "namespace.name"`,
    );
  }
  if (!PG_GUC_RE.test(pgSystemSetting)) {
    throw new Error(
      `Invalid pgSystemSetting "${pgSystemSetting}": must be a qualified Postgres GUC name matching "namespace.name"`,
    );
  }
  if (pgTenantSetting === pgSystemSetting) {
    throw new Error(
      `Invalid Postgres settings: pgTenantSetting and pgSystemSetting must be distinct (both were "${pgTenantSetting}")`,
    );
  }

  const modelsMap = normalizeDmmf(options.dmmf);
  const rootModelSet: ReadonlySet<string> = new Set(options.rootModels);

  for (const modelName of rootModelSet) {
    const model = modelsMap.get(modelName);
    if (!model) {
      throw new Error(
        `Invalid rootModels entry "${modelName}": model not found in DMMF (check model name spelling and casing)`,
      );
    }
    const hasTenantScalar = model.fields.some(
      f => f.name === tenantColumn && f.kind === 'scalar',
    );
    if (!hasTenantScalar) {
      throw new Error(
        `Invalid rootModels entry "${modelName}": model has no scalar field "${tenantColumn}"`,
      );
    }
  }

  const hasRelationFromFieldsMeta = [...modelsMap.values()].some(m =>
    m.fields.some(f => f.kind === 'object' && Array.isArray(f.relationFromFields)),
  );
  const metaMap = buildModelMeta(
    modelsMap,
    tenantRelation,
    options.tenantReferenceField,
  );

  // ── Layer-1 query & nested write scoping helpers ──

  const scopeWhere = (model: string, where: unknown, tenantId: TId): unknown =>
    rootModelSet.has(model) && isObj(where)
      ? { ...where, [tenantColumn]: tenantId }
      : where;

  const scopeRelation = (
    field: DmmfField,
    value: unknown,
    tenantId: TId,
  ): unknown => {
    if (!isObj(value)) return value;

    const target = field.type;
    const targetMeta = metaMap.get(target);
    const isList = Boolean(field.isList);
    const out: Record<string, unknown> = { ...value };

    if (out.create !== undefined) {
      out.create = mapOne(out.create, d =>
        scopeCreate(target, d, tenantId, {
          allowChecked: true,
          viaRelationName: field.relationName,
        }),
      );
    }

    if (isObj(out.createMany)) {
      out.createMany = {
        ...out.createMany,
        data: mapOne(out.createMany.data, d =>
          scopeCreate(target, d, tenantId, {
            allowChecked: false,
            viaRelationName: field.relationName,
          }),
        ),
      };
    }

    if (out.connectOrCreate !== undefined) {
      out.connectOrCreate = mapOne(out.connectOrCreate, c =>
        isObj(c)
          ? {
              ...c,
              where: scopeWhere(target, c.where, tenantId),
              create: scopeCreate(target, c.create, tenantId, {
                allowChecked: true,
                viaRelationName: field.relationName,
              }),
            }
          : c,
      );
    }

    if (out.connect !== undefined) {
      out.connect = mapOne(out.connect, w => scopeWhere(target, w, tenantId));
    }
    if (out.set !== undefined) {
      out.set = mapOne(out.set, w => scopeWhere(target, w, tenantId));
    }

    if (out.disconnect !== undefined && typeof out.disconnect !== 'boolean') {
      out.disconnect = mapOne(out.disconnect, w => scopeWhere(target, w, tenantId));
    }
    if (out.delete !== undefined && typeof out.delete !== 'boolean') {
      out.delete = mapOne(out.delete, w => scopeWhere(target, w, tenantId));
    }
    if (out.deleteMany !== undefined && typeof out.deleteMany !== 'boolean') {
      out.deleteMany = mapOne(out.deleteMany, w => scopeWhere(target, w, tenantId));
    }

    if (out.upsert !== undefined) {
      out.upsert = mapOne(out.upsert, u => {
        if (!isObj(u)) return u;
        const next: Record<string, unknown> = {
          ...u,
          create: scopeCreate(target, u.create, tenantId, {
            allowChecked: true,
            viaRelationName: field.relationName,
          }),
          update: scopeUpdate(target, u.update, tenantId),
        };
        if (u.where !== undefined || isList) {
          next.where = scopeWhere(target, u.where, tenantId);
        }
        return next;
      });
    }

    if (out.update !== undefined) {
      out.update = mapOne(out.update, u => {
        if (!isObj(u)) return u;
        const isWhereDataForm =
          isList ||
          'where' in u ||
          ('data' in u && isObj(u.data) && !targetMeta?.fieldNames.has('data'));
        if (isWhereDataForm) {
          const next: Record<string, unknown> = {
            ...u,
            data: scopeUpdate(target, u.data, tenantId),
          };
          if (u.where !== undefined || isList) {
            next.where = scopeWhere(target, u.where, tenantId);
          }
          return next;
        }
        return scopeUpdate(target, u, tenantId);
      });
    }

    if (out.updateMany !== undefined) {
      out.updateMany = mapOne(out.updateMany, u =>
        isObj(u)
          ? {
              ...u,
              where: scopeWhere(target, u.where, tenantId),
              data: scopeUpdate(target, u.data, tenantId),
            }
          : u,
      );
    }

    return out;
  };

  const scopeRelations = (
    modelName: string,
    data: Record<string, unknown>,
    tenantId: TId,
  ): Record<string, unknown> => {
    const out: Record<string, unknown> = { ...data };
    const meta = metaMap.get(modelName);
    if (!meta) return out;
    for (const field of meta.relationFields) {
      const value = out[field.name];
      if (value !== undefined) {
        out[field.name] = scopeRelation(field, value, tenantId);
      }
    }
    return out;
  };

  const scopeCreate = (
    modelName: string,
    data: unknown,
    tenantId: TId,
    opts: ScopeCreateOptions,
  ): unknown => {
    if (!isObj(data)) return data;

    const isRoot = rootModelSet.has(modelName);
    let base: Record<string, unknown> = data;
    if (isRoot) {
      base = { ...data };
      delete base[tenantColumn];
      delete base[tenantRelation];
    }

    const out = scopeRelations(modelName, base, tenantId);
    if (!isRoot) return out;

    const meta = metaMap.get(modelName);
    if (
      opts.viaRelationName !== undefined &&
      meta?.tenantRelField?.relationName === opts.viaRelationName
    ) {
      return out;
    }

    let useChecked = false;
    if (opts.allowChecked && meta?.tenantRelField !== undefined) {
      if (hasRelationFromFieldsMeta) {
        for (const relName of meta.forwardRelationNames) {
          if (out[relName] !== undefined) {
            useChecked = true;
            break;
          }
        }
      } else {
        const presentRels = meta.relationFields.filter(
          f => out[f.name] !== undefined,
        );
        if (presentRels.length > 0) {
          const absentRels = meta.relationFields.filter(
            f => out[f.name] === undefined,
          );
          let hasAbsentRelScalarFk = false;
          if (absentRels.length > 0) {
            const absentFkCandidates = new Set<string>();
            for (const rel of absentRels) {
              const lower = rel.name.toLowerCase();
              absentFkCandidates.add(`${lower}id`);
              absentFkCandidates.add(`${lower}_id`);
            }
            for (const key of Object.keys(out)) {
              if (
                out[key] !== undefined &&
                meta.scalarFieldNames.has(key) &&
                absentFkCandidates.has(key.toLowerCase())
              ) {
                hasAbsentRelScalarFk = true;
                break;
              }
            }
          }
          useChecked = !hasAbsentRelScalarFk;
        }
      }
    }

    if (useChecked && meta) {
      return {
        ...out,
        [tenantRelation]: { connect: { [meta.tenantRefField]: tenantId } },
      };
    }

    return { ...out, [tenantColumn]: tenantId };
  };

  const scopeUpdate = (
    modelName: string,
    data: unknown,
    tenantId: TId,
  ): unknown => {
    if (!isObj(data)) return data;
    const out = scopeRelations(modelName, data, tenantId);
    if (rootModelSet.has(modelName)) {
      delete out[tenantColumn];
      delete out[tenantRelation];
    }
    return out;
  };

  // ── Layer-2 Postgres RLS session-local GUC helpers ──

  const currentFlags = (): RlsFlags => {
    const ctx = readContext();
    if (ctx?.system) {
      return SYSTEM_FLAGS;
    }
    if (hasValidTenantId(ctx?.tenantId)) {
      return { tenant: String(ctx.tenantId), system: 'off' };
    }
    return { tenant: '', system: 'off' };
  };

  // is_local = true: setting lasts for the current transaction only, safe with connection pooling.
  const setFlags = (
    client: Pick<PrismaClientLike, '$executeRaw'>,
    flags: RlsFlags,
  ) =>
    client.$executeRaw`SELECT set_config(${pgTenantSetting}, ${flags.tenant}, true), set_config(${pgSystemSetting}, ${flags.system}, true)`;

  // ── Tenant-scoped Prisma client extension ──

  const prismaExtended = baseClient.$extends({
    name: 'prisma-pg-rls-tenant',
    query: {
      async $allOperations({
        model,
        operation,
        args,
        query,
        __internalParams,
      }: AllOperationsParams) {
        const inTransaction = Boolean(__internalParams?.transaction);
        const runWithFlags = async (a: unknown) => {
          if (inTransaction) {
            return query(a);
          }
          const flags = currentFlags();
          const [, result] = await baseClient.$transaction([
            setFlags(baseClient, flags),
            query(a),
          ]);
          return result;
        };

        if (!model) {
          if (!RAW_OPS.has(operation)) {
            return query(args);
          }
          return runWithFlags(args);
        }

        const ctx = readContext();
        if (ctx?.system) {
          return runWithFlags(args);
        }

        if (!rootModelSet.has(model)) {
          if (
            ctx &&
            hasValidTenantId(ctx.tenantId) &&
            (operation === 'create' ||
              operation === 'update' ||
              operation === 'upsert') &&
            isObj(args)
          ) {
            const a: Record<string, unknown> = { ...args };
            if (operation === 'upsert') {
              if (isObj(a.create)) {
                a.create = scopeRelations(model, a.create, ctx.tenantId);
              }
              if (isObj(a.update)) {
                a.update = scopeRelations(model, a.update, ctx.tenantId);
              }
            } else if (isObj(a.data)) {
              a.data = scopeRelations(model, a.data, ctx.tenantId);
            }
            return runWithFlags(a);
          }
          return runWithFlags(args);
        }

        const tenantId = ctx?.tenantId;
        assertValidTenantId(tenantId, model, operation);

        const a: Record<string, unknown> = isObj(args) ? { ...args } : {};

        if (WHERE_OPS.has(operation)) {
          a.where = {
            ...(isObj(a.where) ? a.where : {}),
            [tenantColumn]: tenantId,
          };
        }

        switch (operation) {
          case 'create':
            a.data = scopeCreate(model, a.data, tenantId, { allowChecked: true });
            break;
          case 'createMany':
          case 'createManyAndReturn':
            a.data = mapOne(a.data, d =>
              scopeCreate(model, d, tenantId, { allowChecked: false }),
            );
            break;
          case 'update':
          case 'updateMany':
          case 'updateManyAndReturn':
            a.data = scopeUpdate(model, a.data, tenantId);
            break;
          case 'upsert':
            a.create = scopeCreate(model, a.create, tenantId, { allowChecked: true });
            a.update = scopeUpdate(model, a.update, tenantId);
            break;
        }

        return runWithFlags(a);
      },
    },
  }) as TClient;

  // ── System-mode Prisma client extension (bypasses tenant filter, sets system GUC) ──

  const prismaSystemExtended = baseClient.$extends({
    name: 'prisma-pg-rls-system',
    query: {
      async $allOperations({
        model,
        operation,
        args,
        query,
        __internalParams,
      }: AllOperationsParams) {
        if (Boolean(__internalParams?.transaction)) {
          return query(args);
        }
        if (!model && !RAW_OPS.has(operation)) {
          return query(args);
        }
        const [, result] = await baseClient.$transaction([
          setFlags(baseClient, SYSTEM_FLAGS),
          query(args),
        ]);
        return result;
      },
    },
  }) as TClient;

  // ── Transaction helpers ──

  const tenantTransaction = <T>(
    fn: (tx: ScopedTx<TClient>) => Promise<T>,
    txOptions?: InteractiveTxOptions,
  ): Promise<T> => {
    const flags = currentFlags();
    const run = async (tx: unknown) => {
      await setFlags(tx as Pick<PrismaClientLike, '$executeRaw'>, flags);
      return fn(tx as ScopedTx<TClient>);
    };
    return txOptions !== undefined
      ? prismaExtended.$transaction(run, txOptions)
      : prismaExtended.$transaction(run);
  };

  const tenantBatch = async <T extends readonly PromiseLike<unknown>[]>(
    ops: [...T],
    txOptions?: BatchTxOptions,
  ): Promise<{ [K in keyof T]: Awaited<T[K]> }> => {
    const flags = currentFlags();
    const batchOps = [setFlags(prismaExtended, flags), ...ops];
    const results = (
      txOptions !== undefined
        ? await prismaExtended.$transaction(batchOps, txOptions)
        : await prismaExtended.$transaction(batchOps)
    ) as unknown[];
    return results.slice(1) as { [K in keyof T]: Awaited<T[K]> };
  };

  const systemTransaction = <T>(
    fn: (tx: ScopedTx<TClient>) => Promise<T>,
    txOptions?: InteractiveTxOptions,
  ): Promise<T> => {
    const run = async (tx: unknown) => {
      await setFlags(tx as Pick<PrismaClientLike, '$executeRaw'>, SYSTEM_FLAGS);
      return fn(tx as ScopedTx<TClient>);
    };
    return txOptions !== undefined
      ? prismaSystemExtended.$transaction(run, txOptions)
      : prismaSystemExtended.$transaction(run);
  };

  const systemBatch = async <T extends readonly PromiseLike<unknown>[]>(
    ops: [...T],
    txOptions?: BatchTxOptions,
  ): Promise<{ [K in keyof T]: Awaited<T[K]> }> => {
    const batchOps = [setFlags(prismaSystemExtended, SYSTEM_FLAGS), ...ops];
    const results = (
      txOptions !== undefined
        ? await prismaSystemExtended.$transaction(batchOps, txOptions)
        : await prismaSystemExtended.$transaction(batchOps)
    ) as unknown[];
    return results.slice(1) as { [K in keyof T]: Awaited<T[K]> };
  };

  const prisma = wrapClientTransactions(
    prismaExtended,
    tenantTransaction,
    tenantBatch,
  );
  const prismaSystem = wrapClientTransactions(
    prismaSystemExtended,
    systemTransaction,
    systemBatch,
  );

  return {
    prisma,
    prismaSystem,
    tenantTransaction,
    tenantBatch,
  };
}
