import { describe, expect, it } from 'vitest';
import { runAsTenant, type TenantContext } from '../../src/context';
import {
  createTenantPrisma,
  type DmmfInput,
  type DmmfModel,
  type PrismaClientLike,
} from '../../src/extension';

interface CapturedRawCall {
  strings: readonly string[];
  values: readonly unknown[];
}

interface CapturedQueryCall {
  model: string | undefined;
  operation: string;
  args: unknown;
}

interface MockDelegate {
  findUnique: (args?: unknown) => Promise<unknown>;
  findUniqueOrThrow: (args?: unknown) => Promise<unknown>;
  findFirst: (args?: unknown) => Promise<unknown>;
  findFirstOrThrow: (args?: unknown) => Promise<unknown>;
  findMany: (args?: unknown) => Promise<unknown>;
  count: (args?: unknown) => Promise<unknown>;
  aggregate: (args?: unknown) => Promise<unknown>;
  groupBy: (args?: unknown) => Promise<unknown>;
  create: (args?: unknown) => Promise<unknown>;
  createMany: (args?: unknown) => Promise<unknown>;
  createManyAndReturn: (args?: unknown) => Promise<unknown>;
  update: (args?: unknown) => Promise<unknown>;
  updateMany: (args?: unknown) => Promise<unknown>;
  updateManyAndReturn: (args?: unknown) => Promise<unknown>;
  upsert: (args?: unknown) => Promise<unknown>;
  delete: (args?: unknown) => Promise<unknown>;
  deleteMany: (args?: unknown) => Promise<unknown>;
}

interface MockExtendedClient extends PrismaClientLike {
  project: MockDelegate;
  projectMeta: MockDelegate;
  task: MockDelegate;
  node: MockDelegate;
  systemConfig: MockDelegate;
  tenant: MockDelegate;
}

function createMockBaseClient() {
  const rawCalls: CapturedRawCall[] = [];
  const queryCalls: CapturedQueryCall[] = [];

  const executeRaw = (strings: TemplateStringsArray | any, ...values: unknown[]) => {
    rawCalls.push({
      strings: Array.isArray(strings) ? [...strings] : [String(strings)],
      values,
    });
    return Promise.resolve(1);
  };

  const baseClient: PrismaClientLike = {
    $executeRaw: executeRaw,
    $transaction: async (arg: unknown) => {
      if (Array.isArray(arg)) {
        return Promise.all(arg);
      }
      if (typeof arg === 'function') {
        return (arg as (tx: { $executeRaw: typeof executeRaw }) => Promise<unknown>)({
          $executeRaw: executeRaw,
        });
      }
      return undefined;
    },
    $extends(ext: {
      name?: string;
      query: {
        $allOperations: (params: {
          model?: string;
          operation: string;
          args: unknown;
          query: (args: unknown) => Promise<unknown>;
          __internalParams?: { transaction?: unknown };
        }) => Promise<unknown>;
      };
    }) {
      const allOps = ext.query.$allOperations;

      const rootTarget: Record<string, unknown> = {
        $transaction: baseClient.$transaction,
        $extends: baseClient.$extends,
        $executeRaw: (strings: TemplateStringsArray | any, ...values: unknown[]) =>
          allOps({
            model: undefined,
            operation: '$executeRaw',
            args: { strings, values },
            query: (a) => {
              queryCalls.push({ model: undefined, operation: '$executeRaw', args: a });
              return Promise.resolve(1);
            },
          }),
        $queryRaw: (strings: TemplateStringsArray | any, ...values: unknown[]) =>
          allOps({
            model: undefined,
            operation: '$queryRaw',
            args: { strings, values },
            query: (a) => {
              queryCalls.push({ model: undefined, operation: '$queryRaw', args: a });
              return Promise.resolve([]);
            },
          }),
      };

      const delegateCache = new Map<string, MockDelegate>();

      return new Proxy(rootTarget, {
        get(target, prop) {
          if (typeof prop !== 'string') {
            return Reflect.get(target, prop);
          }
          if (prop in target) {
            return target[prop];
          }
          let delegate = delegateCache.get(prop);
          if (!delegate) {
            const modelName = prop.charAt(0).toUpperCase() + prop.slice(1);
            delegate = new Proxy(
              {},
              {
                get(_dTarget, opProp) {
                  if (typeof opProp !== 'string') return undefined;
                  return (args?: unknown) =>
                    allOps({
                      model: modelName,
                      operation: opProp,
                      args,
                      query: (rewrittenArgs) => {
                        queryCalls.push({
                          model: modelName,
                          operation: opProp,
                          args: rewrittenArgs,
                        });
                        return Promise.resolve({
                          model: modelName,
                          operation: opProp,
                          args: rewrittenArgs,
                        });
                      },
                    });
                },
              },
            ) as MockDelegate;
            delegateCache.set(prop, delegate);
          }
          return delegate;
        },
      }) as unknown as MockExtendedClient;
    },
  };

  return {
    baseClient: baseClient as MockExtendedClient,
    rawCalls,
    queryCalls,
  };
}

function buildModels(tenantCol = 'tenantId', tenantRel = 'tenant'): DmmfModel[] {
  return [
    {
      name: 'Tenant',
      fields: [
        { name: 'id', kind: 'scalar', type: 'Int' },
        { name: 'slug', kind: 'scalar', type: 'String' },
        {
          name: 'projects',
          kind: 'object',
          type: 'Project',
          isList: true,
          relationName: 'ProjectToTenant',
        },
      ],
    },
    {
      name: 'Project',
      fields: [
        { name: 'id', kind: 'scalar', type: 'Int' },
        { name: tenantCol, kind: 'scalar', type: 'Int' },
        { name: 'name', kind: 'scalar', type: 'String' },
        {
          name: tenantRel,
          kind: 'object',
          type: 'Tenant',
          isList: false,
          relationName: 'ProjectToTenant',
          relationFromFields: [tenantCol],
          relationToFields: ['id'],
        },
        {
          name: 'tasks',
          kind: 'object',
          type: 'Task',
          isList: true,
          relationName: 'ProjectToTask',
          relationFromFields: [],
          relationToFields: [],
        },
        {
          name: 'meta',
          kind: 'object',
          type: 'ProjectMeta',
          isList: false,
          relationName: 'ProjectToProjectMeta',
          relationFromFields: [],
          relationToFields: [],
        },
      ],
    },
    {
      name: 'ProjectMeta',
      fields: [
        { name: 'id', kind: 'scalar', type: 'Int' },
        { name: tenantCol, kind: 'scalar', type: 'Int' },
        { name: 'projectId', kind: 'scalar', type: 'Int' },
        { name: 'data', kind: 'scalar', type: 'Json' },
        {
          name: tenantRel,
          kind: 'object',
          type: 'Tenant',
          isList: false,
          relationName: 'ProjectMetaToTenant',
          relationFromFields: [tenantCol],
          relationToFields: ['id'],
        },
        {
          name: 'project',
          kind: 'object',
          type: 'Project',
          isList: false,
          relationName: 'ProjectToProjectMeta',
          relationFromFields: ['projectId'],
          relationToFields: ['id'],
        },
      ],
    },
    {
      name: 'Task',
      fields: [
        { name: 'id', kind: 'scalar', type: 'Int' },
        { name: tenantCol, kind: 'scalar', type: 'Int' },
        { name: 'projectId', kind: 'scalar', type: 'Int' },
        { name: 'title', kind: 'scalar', type: 'String' },
        {
          name: tenantRel,
          kind: 'object',
          type: 'Tenant',
          isList: false,
          relationName: 'TaskToTenant',
          relationFromFields: [tenantCol],
          relationToFields: ['id'],
        },
        {
          name: 'project',
          kind: 'object',
          type: 'Project',
          isList: false,
          relationName: 'ProjectToTask',
          relationFromFields: ['projectId'],
          relationToFields: ['id'],
        },
      ],
    },
    {
      name: 'SystemConfig',
      fields: [
        { name: 'id', kind: 'scalar', type: 'Int' },
        { name: 'key', kind: 'scalar', type: 'String' },
        { name: 'value', kind: 'scalar', type: 'String' },
      ],
    },
  ];
}

function toPrisma56Dmmf(models: readonly DmmfModel[]): DmmfInput {
  return { datamodel: { models } };
}

function toPrisma7RuntimeDataModel(models: readonly DmmfModel[]): DmmfInput {
  const map: Record<string, { readonly fields: readonly DmmfModel['fields'][number][] }> = {};
  for (const m of models) {
    map[m.name] = { fields: m.fields };
  }
  return { models: map };
}

describe('createTenantPrisma (unit)', () => {
  it('supports both Prisma 5/6 DMMF and Prisma 7 runtimeDataModel shapes', async () => {
    const models = buildModels();

    for (const dmmf of [toPrisma56Dmmf(models), toPrisma7RuntimeDataModel(models)]) {
      const { baseClient, queryCalls, rawCalls } = createMockBaseClient();
      const { prisma } = createTenantPrisma(baseClient, {
        dmmf,
        rootModels: ['Project', 'ProjectMeta', 'Task'],
      });

      await runAsTenant(7, () => prisma.project.findMany({ where: { name: 'Alpha' } }));

      expect(queryCalls).toHaveLength(1);
      expect(queryCalls[0]).toEqual({
        model: 'Project',
        operation: 'findMany',
        args: { where: { name: 'Alpha', tenantId: 7 } },
      });
      expect(rawCalls).toHaveLength(1);
      expect(rawCalls[0]?.values).toEqual(['app.tenant_id', '7', 'app.system', 'off']);
    }
  });

  it('throws at init time on unknown rootModels, missing tenantColumn, invalid GUCs, or identical GUC names', () => {
    const dmmf = toPrisma56Dmmf(buildModels());

    expect(() => {
      const { baseClient } = createMockBaseClient();
      createTenantPrisma(baseClient, { dmmf, rootModels: ['project'] });
    }).toThrow(/Invalid rootModels entry "project": model not found in DMMF/);

    expect(() => {
      const { baseClient } = createMockBaseClient();
      createTenantPrisma(baseClient, { dmmf, rootModels: ['SystemConfig'] });
    }).toThrow(/Invalid rootModels entry "SystemConfig": model has no scalar field "tenantId"/);

    expect(() => {
      const { baseClient } = createMockBaseClient();
      createTenantPrisma(baseClient, {
        dmmf,
        rootModels: ['Project'],
        pgTenantSetting: 'tenant_id',
      });
    }).toThrow(/Invalid pgTenantSetting/);

    expect(() => {
      const { baseClient } = createMockBaseClient();
      createTenantPrisma(baseClient, {
        dmmf,
        rootModels: ['Project'],
        pgSystemSetting: 'app.sys-mode',
      });
    }).toThrow(/Invalid pgSystemSetting/);

    expect(() => {
      const { baseClient } = createMockBaseClient();
      createTenantPrisma(baseClient, {
        dmmf,
        rootModels: ['Project'],
        pgTenantSetting: 'app.same',
        pgSystemSetting: 'app.same',
      });
    }).toThrow(/must be distinct/);
  });

  it('supports custom tenantColumn, tenantRelation, and custom getContext override', async () => {
    const models = buildModels('orgId', 'org');
    const { baseClient, queryCalls } = createMockBaseClient();

    const { prisma } = createTenantPrisma(baseClient, {
      dmmf: toPrisma7RuntimeDataModel(models),
      rootModels: ['Project', 'Task'],
      tenantColumn: 'orgId',
      tenantRelation: 'org',
      getContext: () => ({ tenantId: 'org-custom-42' }),
    });

    // Should work even outside AsyncLocalStorage because custom getContext provides the tenant
    await prisma.task.create({
      data: {
        title: 'Write tests',
        project: { connect: { id: 10 } },
      },
    });

    expect(queryCalls[0]?.args).toEqual({
      data: {
        title: 'Write tests',
        project: { connect: { id: 10, orgId: 'org-custom-42' } },
        org: { connect: { id: 'org-custom-42' } },
      },
    });
  });

  it('rewrites createManyAndReturn and updateManyAndReturn properly with custom tenantColumn/tenantRelation', async () => {
    const models = buildModels('orgId', 'org');
    const { baseClient, queryCalls } = createMockBaseClient();

    const { prisma } = createTenantPrisma(baseClient, {
      dmmf: toPrisma56Dmmf(models),
      rootModels: ['Project', 'Task'],
      tenantColumn: 'orgId',
      tenantRelation: 'org',
    });

    await runAsTenant(55, async () => {
      // createManyAndReturn must inject scalar orgId and never org: { connect }, even with a forward relation
      await prisma.task.createManyAndReturn({
        data: [
          { title: 'T1', orgId: 999, project: { connect: { id: 1 } } },
          { title: 'T2', org: { connect: { id: 888 } }, projectId: 2 },
        ],
      });

      // updateManyAndReturn must inject where.orgId and strip orgId/org from data
      await prisma.task.updateManyAndReturn({
        where: { title: 'T1' },
        data: {
          title: 'T1-updated',
          orgId: 999,
          org: { connect: { id: 888 } },
        },
      });
    });

    expect(queryCalls[0]).toEqual({
      model: 'Task',
      operation: 'createManyAndReturn',
      args: {
        data: [
          { title: 'T1', project: { connect: { id: 1, orgId: 55 } }, orgId: 55 },
          { title: 'T2', projectId: 2, orgId: 55 },
        ],
      },
    });

    expect(queryCalls[1]).toEqual({
      model: 'Task',
      operation: 'updateManyAndReturn',
      args: {
        where: { title: 'T1', orgId: 55 },
        data: { title: 'T1-updated' },
      },
    });
  });

  it('scopeCreate strips caller-supplied conflicting tenantId and tenant.connect before injecting current tenant', async () => {
    const { baseClient, queryCalls } = createMockBaseClient();
    const { prisma } = createTenantPrisma(baseClient, {
      dmmf: toPrisma56Dmmf(buildModels()),
      rootModels: ['Project', 'Task'],
    });

    await runAsTenant(12, async () => {
      // Unchecked/scalar create path (no forward relation)
      await prisma.project.create({
        data: {
          name: 'Spoofed Scalar',
          tenantId: 999,
          tenant: { connect: { id: 999 } },
        },
      });

      // Checked create path (with forward relation `project`)
      await prisma.task.create({
        data: {
          title: 'Spoofed Checked',
          tenantId: 999,
          tenant: { connect: { id: 999 } },
          project: { connect: { id: 3 } },
        },
      });
    });

    expect(queryCalls[0]?.args).toEqual({
      data: {
        name: 'Spoofed Scalar',
        tenantId: 12,
      },
    });

    expect(queryCalls[1]?.args).toEqual({
      data: {
        title: 'Spoofed Checked',
        project: { connect: { id: 3, tenantId: 12 } },
        tenant: { connect: { id: 12 } },
      },
    });
  });

  it('scopeUpdate on to-one relation whose model has a `data` column strips tenantId without misclassifying `data` as { where, data }', async () => {
    const { baseClient, queryCalls } = createMockBaseClient();
    const { prisma } = createTenantPrisma(baseClient, {
      dmmf: toPrisma56Dmmf(buildModels()),
      rootModels: ['Project', 'ProjectMeta'],
    });

    await runAsTenant(21, async () => {
      // Direct to-one update form on ProjectMeta (which has a `data` Json field)
      await prisma.project.update({
        where: { id: 1 },
        data: {
          tenantId: 999,
          meta: {
            update: {
              tenantId: 999,
              tenant: { connect: { id: 999 } },
              data: { theme: 'dark', nested: { ok: true } },
            },
          },
        },
      });

      // Explicit { where, data } to-one update form
      await prisma.project.update({
        where: { id: 1 },
        data: {
          meta: {
            update: {
              where: { id: 5 },
              data: {
                tenantId: 999,
                data: { theme: 'light' },
              },
            },
          },
        },
      });
    });

    expect(queryCalls[0]?.args).toEqual({
      where: { id: 1, tenantId: 21 },
      data: {
        meta: {
          update: {
            data: { theme: 'dark', nested: { ok: true } },
          },
        },
      },
    });

    expect(queryCalls[1]?.args).toEqual({
      where: { id: 1, tenantId: 21 },
      data: {
        meta: {
          update: {
            where: { id: 5, tenantId: 21 },
            data: {
              data: { theme: 'light' },
            },
          },
        },
      },
    });
  });

  it('accepts UUID strings and numeric 0 for set_config and fails closed on empty/null/NaN tenant IDs', async () => {
    const { baseClient, rawCalls, queryCalls } = createMockBaseClient();
    let overrideCtx: TenantContext<any> | undefined;

    const { prisma } = createTenantPrisma(baseClient, {
      dmmf: toPrisma56Dmmf(buildModels()),
      rootModels: ['Project'],
      getContext: () => overrideCtx,
    });

    // Numeric 0
    overrideCtx = { tenantId: 0 };
    await prisma.project.findMany({});
    expect(rawCalls[0]?.values).toEqual(['app.tenant_id', '0', 'app.system', 'off']);
    expect(queryCalls[0]?.args).toEqual({ where: { tenantId: 0 } });

    // UUID string
    const uuid = '550e8400-e29b-41d4-a716-446655440000';
    overrideCtx = { tenantId: uuid };
    await prisma.project.findMany({});
    expect(rawCalls[1]?.values).toEqual(['app.tenant_id', uuid, 'app.system', 'off']);
    expect(queryCalls[1]?.args).toEqual({ where: { tenantId: uuid } });

    // Fail closed on invalid tenant IDs
    for (const bad of ['', '   ', null, undefined, NaN, Infinity]) {
      overrideCtx = { tenantId: bad };
      await expect(prisma.project.findMany({})).rejects.toThrow(
        /Tenant context missing or invalid/,
      );
    }

    // Outside context (undefined) also fails closed
    overrideCtx = undefined;
    await expect(prisma.project.findMany({})).rejects.toThrow(
      /Tenant context missing or invalid/,
    );
  });

  it('handles stripped Prisma 7 _runtimeDataModel (no relationFromFields, relationToFields, or isList) and tenantReferenceField', async () => {
    const strippedPrisma7RuntimeDataModel: DmmfInput = {
      models: {
        Tenant: {
          fields: [
            { name: 'id', kind: 'scalar', type: 'Int' },
            { name: 'uuid', kind: 'scalar', type: 'String' },
            { name: 'projects', kind: 'object', type: 'Project', relationName: 'ProjectToTenant' },
            { name: 'tasks', kind: 'object', type: 'Task', relationName: 'TaskToTenant' },
            { name: 'nodes', kind: 'object', type: 'Node', relationName: 'NodeToTenant' },
          ],
        },
        Project: {
          fields: [
            { name: 'id', kind: 'scalar', type: 'Int' },
            { name: 'tenantId', kind: 'scalar', type: 'Int' },
            { name: 'name', kind: 'scalar', type: 'String' },
            { name: 'tenant', kind: 'object', type: 'Tenant', relationName: 'ProjectToTenant' },
            { name: 'tasks', kind: 'object', type: 'Task', relationName: 'ProjectToTask' },
          ],
        },
        Task: {
          fields: [
            { name: 'id', kind: 'scalar', type: 'Int' },
            { name: 'tenantId', kind: 'scalar', type: 'Int' },
            { name: 'projectId', kind: 'scalar', type: 'Int' },
            { name: 'title', kind: 'scalar', type: 'String' },
            { name: 'tenant', kind: 'object', type: 'Tenant', relationName: 'TaskToTenant' },
            { name: 'project', kind: 'object', type: 'Project', relationName: 'ProjectToTask' },
          ],
        },
        Node: {
          fields: [
            { name: 'id', kind: 'scalar', type: 'Int' },
            { name: 'tenantId', kind: 'scalar', type: 'Int' },
            { name: 'parentId', kind: 'scalar', type: 'Int' },
            { name: 'title', kind: 'scalar', type: 'String' },
            { name: 'tenant', kind: 'object', type: 'Tenant', relationName: 'NodeToTenant' },
            { name: 'parent', kind: 'object', type: 'Node', relationName: 'NodeTree' },
            { name: 'children', kind: 'object', type: 'Node', relationName: 'NodeTree' },
          ],
        },
      },
    };

    const { baseClient, queryCalls } = createMockBaseClient();
    const { prisma } = createTenantPrisma(baseClient, {
      dmmf: strippedPrisma7RuntimeDataModel,
      rootModels: ['Project', 'Task', 'Node'],
    });

    await runAsTenant(33, async () => {
      // 1. Checked create via relation `project` -> emits `tenant: { connect: { id: 33 } }`
      await prisma.task.create({
        data: { title: 'Checked', project: { connect: { id: 1 } } },
      });

      // 2. Unchecked create via scalar FK `projectId` -> emits scalar `tenantId: 33`
      await prisma.task.create({
        data: { title: 'Unchecked', projectId: 1 },
      });

      // 3. Mixed scalar FK `parentId` + nested relation `children` -> emits scalar `tenantId: 33`
      await prisma.node.create({
        data: {
          title: 'ChildWithParentFk',
          parentId: 5,
          children: { create: [{ title: 'Leaf' }] },
        },
      });
    });

    expect(queryCalls[0]?.args).toEqual({
      data: {
        title: 'Checked',
        project: { connect: { id: 1, tenantId: 33 } },
        tenant: { connect: { id: 33 } },
      },
    });

    expect(queryCalls[1]?.args).toEqual({
      data: {
        title: 'Unchecked',
        projectId: 1,
        tenantId: 33,
      },
    });

    expect(queryCalls[2]?.args).toEqual({
      data: {
        title: 'ChildWithParentFk',
        parentId: 5,
        children: { create: [{ title: 'Leaf', tenantId: 33 }] },
        tenantId: 33,
      },
    });

    // Verify custom `tenantReferenceField: 'uuid'` emits `tenant: { connect: { uuid: ... } }`
    const { baseClient: customBase, queryCalls: customCalls } = createMockBaseClient();
    const { prisma: customPrisma } = createTenantPrisma(customBase, {
      dmmf: strippedPrisma7RuntimeDataModel,
      rootModels: ['Project', 'Task'],
      tenantReferenceField: 'uuid',
    });

    await runAsTenant('org-uuid-33', () =>
      customPrisma.task.create({
        data: { title: 'Checked', project: { connect: { id: 1 } } },
      }),
    );

    expect(customCalls[0]?.args).toEqual({
      data: {
        title: 'Checked',
        project: { connect: { id: 1, tenantId: 'org-uuid-33' } },
        tenant: { connect: { uuid: 'org-uuid-33' } },
      },
    });
  });
});
