import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runAsTenant } from '../src/index';
import {
  createTestClients,
  seedTwoTenants,
  setupTestDatabase,
  type TestClients,
} from './setup';

describe('Nested Writes, Tenant Auto-Scoping & Mutation Protection', () => {
  let clients: TestClients;
  let tenantA: { id: number; slug: string };
  let tenantB: { id: number; slug: string };
  let projectAId: number;
  let projectBId: number;
  let taskBId: number;

  beforeAll(async () => {
    await setupTestDatabase();
    clients = createTestClients();
    ({ tenantA, tenantB } = await seedTwoTenants(clients.prismaSystem));

    const projectA = await clients.prismaSystem.project.create({
      data: {
        name: 'Seed Project A',
        tenantId: tenantA.id,
        meta: {
          create: {
            tenantId: tenantA.id,
            data: { initial: true },
          },
        },
      },
    });
    const projectB = await clients.prismaSystem.project.create({
      data: {
        name: 'Seed Project B',
        tenantId: tenantB.id,
        tasks: {
          create: [{ title: 'Seed Task B', tenantId: tenantB.id }],
        },
      },
      include: { tasks: true },
    });

    projectAId = projectA.id;
    projectBId = projectB.id;
    const firstTaskB = projectB.tasks[0];
    if (!firstTaskB) {
      throw new Error('Expected Seed Task B to be created');
    }
    taskBId = firstTaskB.id;
  });

  afterAll(async () => {
    await clients?.disconnect();
  });

  it('1. auto-populates tenantId across nested create (Project + Tasks + ProjectMeta)', async () => {
    const created = await runAsTenant(tenantA.id, () =>
      clients.prisma.project.create({
        data: {
          name: 'P1',
          tasks: {
            create: [{ title: 'T1' }, { title: 'T2' }],
          },
          meta: {
            create: { data: { env: 'prod' } },
          },
        } as any,
        include: {
          tasks: { orderBy: { title: 'asc' } },
          meta: true,
        },
      }),
    );

    expect(created.tenantId).toBe(tenantA.id);
    expect(created.name).toBe('P1');
    expect(created.tasks).toHaveLength(2);
    expect(created.tasks.every((t) => t.tenantId === tenantA.id)).toBe(true);
    expect(created.tasks.map((t) => t.title)).toEqual(['T1', 'T2']);
    expect(created.meta).not.toBeNull();
    expect(created.meta?.tenantId).toBe(tenantA.id);
    expect(created.meta?.data).toEqual({ env: 'prod' });
  });

  it('2. auto-populates scalar tenantId in nested createMany', async () => {
    const created = await runAsTenant(tenantA.id, () =>
      clients.prisma.project.create({
        data: {
          name: 'P-CreateMany',
          tasks: {
            createMany: {
              data: [{ title: 'M1' }, { title: 'M2' }],
            },
          },
        } as any,
        include: {
          tasks: { orderBy: { title: 'asc' } },
        },
      }),
    );

    expect(created.tenantId).toBe(tenantA.id);
    expect(created.tasks).toHaveLength(2);
    expect(created.tasks.every((t) => t.tenantId === tenantA.id)).toBe(true);
    expect(created.tasks.map((t) => t.title)).toEqual(['M1', 'M2']);
  });

  it('3. injects tenantId on all rows in top-level createMany and createManyAndReturn', async () => {
    const batchResult = await runAsTenant(tenantA.id, () =>
      clients.prisma.project.createMany({
        data: [
          { name: 'TopMany-1' },
          { name: 'TopMany-2', tenantId: tenantB.id },
        ] as any,
      }),
    );
    expect(batchResult.count).toBe(2);

    const createdMany = await clients.prismaSystem.project.findMany({
      where: { name: { in: ['TopMany-1', 'TopMany-2'] } },
      orderBy: { name: 'asc' },
    });
    expect(createdMany).toHaveLength(2);
    expect(createdMany.every((p) => p.tenantId === tenantA.id)).toBe(true);

    const returned = await runAsTenant(tenantA.id, () =>
      clients.prisma.project.createManyAndReturn({
        data: [
          { name: 'TopManyRet-1' },
          { name: 'TopManyRet-2', tenantId: tenantB.id },
        ] as any,
      }),
    );
    expect(returned).toHaveLength(2);
    expect(returned.every((p) => p.tenantId === tenantA.id)).toBe(true);
    expect(returned.map((p) => p.name).sort()).toEqual([
      'TopManyRet-1',
      'TopManyRet-2',
    ]);
  });

  it('4. blocks nested connect targeting another tenant’s project or task', async () => {
    await expect(
      runAsTenant(tenantA.id, () =>
        clients.prisma.task.create({
          data: {
            title: 'CrossTenantConnectProject',
            project: { connect: { id: projectBId } },
          } as any,
        }),
      ),
    ).rejects.toThrow();

    await expect(
      runAsTenant(tenantA.id, () =>
        clients.prisma.project.update({
          where: { id: projectAId },
          data: {
            tasks: { connect: { id: taskBId } },
          },
        }),
      ),
    ).rejects.toThrow();
  });

  it('5. strips conflicting caller tenantId without crashing on checked/unchecked inputs', async () => {
    const createdProject = await runAsTenant(tenantA.id, () =>
      clients.prisma.project.create({
        data: {
          name: 'Conf',
          tenantId: tenantB.id,
          tasks: { create: [{ title: 'T', tenantId: tenantB.id }] },
        } as any,
        include: { tasks: true },
      }),
    );

    expect(createdProject.tenantId).toBe(tenantA.id);
    expect(createdProject.tasks).toHaveLength(1);
    expect(createdProject.tasks[0]?.tenantId).toBe(tenantA.id);

    const createdTask = await runAsTenant(tenantA.id, () =>
      clients.prisma.task.create({
        data: {
          title: 'Conf2',
          tenantId: tenantB.id,
          project: { connect: { id: projectAId } },
        } as any,
      }),
    );

    expect(createdTask.tenantId).toBe(tenantA.id);
    expect(createdTask.projectId).toBe(projectAId);
  });

  it('6. strips tenantId/tenant on update, updateMany, and updateManyAndReturn and blocks cross-tenant updates', async () => {
    const updated = await runAsTenant(tenantA.id, () =>
      clients.prisma.project.update({
        where: { id: projectAId },
        data: {
          name: 'Updated-A-1',
          tenantId: tenantB.id,
          tenant: { connect: { id: tenantB.id } },
        } as any,
      }),
    );
    expect(updated.name).toBe('Updated-A-1');
    expect(updated.tenantId).toBe(tenantA.id);

    const updatedMany = await runAsTenant(tenantA.id, () =>
      clients.prisma.project.updateMany({
        where: { id: projectAId },
        data: {
          name: 'Updated-A-2',
          tenantId: tenantB.id,
        } as any,
      }),
    );
    expect(updatedMany.count).toBe(1);

    const updatedManyRet = await runAsTenant(tenantA.id, () =>
      clients.prisma.project.updateManyAndReturn({
        where: { id: projectAId },
        data: {
          name: 'Updated-A-3',
          tenantId: tenantB.id,
        } as any,
      }),
    );
    expect(updatedManyRet).toHaveLength(1);
    expect(updatedManyRet[0]?.name).toBe('Updated-A-3');
    expect(updatedManyRet[0]?.tenantId).toBe(tenantA.id);

    // Cross-tenant update attempts by ID must affect 0 rows or reject as not-found
    const crossUpdateMany = await runAsTenant(tenantA.id, () =>
      clients.prisma.project.updateMany({
        where: { id: projectBId },
        data: { name: 'Hijacked' },
      }),
    );
    expect(crossUpdateMany.count).toBe(0);

    const crossUpdateManyRet = await runAsTenant(tenantA.id, () =>
      clients.prisma.project.updateManyAndReturn({
        where: { id: projectBId },
        data: { name: 'Hijacked' },
      }),
    );
    expect(crossUpdateManyRet).toEqual([]);

    await expect(
      runAsTenant(tenantA.id, () =>
        clients.prisma.project.update({
          where: { id: projectBId },
          data: { name: 'Hijacked' },
        }),
      ),
    ).rejects.toThrow();

    const intactB = await clients.prismaSystem.project.findUnique({
      where: { id: projectBId },
    });
    expect(intactB?.name).toBe('Seed Project B');
    expect(intactB?.tenantId).toBe(tenantB.id);
  });

  it('7. handles to-one nested update on ProjectMeta (which has a column literally named data) while stripping tenantId', async () => {
    const updatedProject = await runAsTenant(tenantA.id, () =>
      clients.prisma.project.update({
        where: { id: projectAId },
        data: {
          meta: {
            update: {
              data: { updated: true },
              tenantId: tenantB.id,
            } as any,
          },
        },
        include: { meta: true },
      }),
    );

    expect(updatedProject.meta).not.toBeNull();
    expect(updatedProject.meta?.data).toEqual({ updated: true });
    expect(updatedProject.meta?.tenantId).toBe(tenantA.id);
  });

  it('8. upsert creates with tenantId when missing and strips tenantId on update when existing', async () => {
    const targetProject = await runAsTenant(tenantA.id, () =>
      clients.prisma.project.create({
        data: { name: 'Upsert-Target' } as any,
      }),
    );

    // Missing -> create branch
    const createdMeta = await runAsTenant(tenantA.id, () =>
      clients.prisma.projectMeta.upsert({
        where: { projectId: targetProject.id },
        create: {
          projectId: targetProject.id,
          data: { version: 1 },
          tenantId: tenantB.id,
        } as any,
        update: {
          data: { version: 2 },
          tenantId: tenantB.id,
        } as any,
      }),
    );
    expect(createdMeta.tenantId).toBe(tenantA.id);
    expect(createdMeta.data).toEqual({ version: 1 });

    // Existing -> update branch
    const updatedMeta = await runAsTenant(tenantA.id, () =>
      clients.prisma.projectMeta.upsert({
        where: { projectId: targetProject.id },
        create: {
          projectId: targetProject.id,
          data: { version: 1 },
          tenantId: tenantB.id,
        } as any,
        update: {
          data: { version: 2 },
          tenantId: tenantB.id,
          tenant: { connect: { id: tenantB.id } },
        } as any,
      }),
    );
    expect(updatedMeta.id).toBe(createdMeta.id);
    expect(updatedMeta.tenantId).toBe(tenantA.id);
    expect(updatedMeta.data).toEqual({ version: 2 });
  });
});
