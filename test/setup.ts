import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Prisma, PrismaClient } from '@prisma/client';
import { Client } from 'pg';
import {
  createTenantPrisma,
  generateCrossTenantTriggerSql,
  generateRlsSql,
} from '../src/index';

export const ADMIN_DATABASE_URL =
  process.env.DATABASE_URL_ADMIN ??
  'postgresql://postgres:postgres@localhost:5433/prisma_rls_test';

export const APP_DATABASE_URL =
  process.env.DATABASE_URL_APP ??
  'postgresql://app_user:app_password@localhost:5433/prisma_rls_test';

export const ROOT_MODELS: ReadonlySet<string> = new Set([
  'Project',
  'ProjectMeta',
  'Task',
]);

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export interface SetupTestDatabaseOptions {
  protectParentTenantUpdate?: boolean;
}

export async function withAdminClient<T>(
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ connectionString: ADMIN_DATABASE_URL });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

function pushTestSchema(): void {
  const env = {
    ...process.env,
    DATABASE_URL: ADMIN_DATABASE_URL,
  };
  const prismaArgs = [
    'db',
    'push',
    '--schema=test/prisma/schema.prisma',
    '--force-reset',
    '--skip-generate',
  ];

  const localPrismaCli = resolve(
    PROJECT_ROOT,
    'node_modules',
    'prisma',
    'build',
    'index.js',
  );

  try {
    if (existsSync(localPrismaCli)) {
      execFileSync(process.execPath, [localPrismaCli, ...prismaArgs], {
        cwd: PROJECT_ROOT,
        env,
        stdio: 'pipe',
      });
    } else {
      const npxBin = process.platform === 'win32' ? 'npx.cmd' : 'npx';
      execFileSync(npxBin, ['prisma', ...prismaArgs], {
        cwd: PROJECT_ROOT,
        env,
        stdio: 'pipe',
        shell: process.platform === 'win32',
      });
    }
  } catch (err) {
    const e = err as {
      message?: string;
      stdout?: Buffer | string;
      stderr?: Buffer | string;
    };
    const stdout = e.stdout ? e.stdout.toString() : '';
    const stderr = e.stderr ? e.stderr.toString() : '';
    throw new Error(
      `prisma db push failed: ${e.message ?? String(err)}\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`,
    );
  }
}

export async function setupTestDatabase(
  options?: SetupTestDatabaseOptions,
): Promise<void> {
  pushTestSchema();

  const rlsSql = generateRlsSql({
    mode: 'explicit',
    role: 'app_user',
    idType: 'int',
    strictTables: ['Project', 'ProjectMeta', 'Task'],
    sharedTables: ['AuditLog'],
    systemOnlyTables: ['SystemConfig'],
    tenantTable: {
      table: 'Tenant',
      idColumn: 'id',
      allowTenantSelect: true,
    },
  });

  const triggerSql = generateCrossTenantTriggerSql({
    protectParentTenantUpdate: options?.protectParentTenantUpdate ?? false,
  });

  await withAdminClient(async (client) => {
    await client.query(rlsSql);
    await client.query(`ALTER ROLE "app_user" LOGIN PASSWORD 'app_password';`);
    await client.query(triggerSql);
  });
}

export function createTestClients() {
  const adminPrisma = new PrismaClient({
    datasources: { db: { url: ADMIN_DATABASE_URL } },
  });

  const appPrismaUnscoped = new PrismaClient({
    datasources: { db: { url: APP_DATABASE_URL } },
  });

  const { prisma, prismaSystem, tenantTransaction, tenantBatch } =
    createTenantPrisma(appPrismaUnscoped, {
      dmmf: Prisma.dmmf,
      rootModels: ROOT_MODELS,
    });

  const disconnect = async (): Promise<void> => {
    await Promise.all([
      adminPrisma.$disconnect(),
      appPrismaUnscoped.$disconnect(),
    ]);
  };

  return {
    adminPrisma,
    appPrismaUnscoped,
    prisma,
    prismaSystem,
    tenantTransaction,
    tenantBatch,
    disconnect,
  };
}

export type TestClients = ReturnType<typeof createTestClients>;

export async function seedTwoTenants(
  prismaSystem: PrismaClient,
): Promise<{
  tenantA: { id: number; slug: string };
  tenantB: { id: number; slug: string };
}> {
  const tenantA = await prismaSystem.tenant.create({
    data: { slug: 'tenant-a' },
  });
  const tenantB = await prismaSystem.tenant.create({
    data: { slug: 'tenant-b' },
  });
  return { tenantA, tenantB };
}
