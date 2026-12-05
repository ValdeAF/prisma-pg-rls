import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  assertRlsAtStartup,
  createTenantPrisma,
  generateCrossTenantTriggerSql,
  generateRlsSql,
  inspectRls,
  loadMissingCrossTenantTriggers,
  runAsSystem,
  runAsTenant,
} from '../../dist/index.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WORKSPACE_ROOT = path.resolve(__dirname, '../..');

const cliArgs = process.argv.slice(2);
const flags = new Set(cliArgs.filter((a) => a.startsWith('--')));
const positional = cliArgs.filter((a) => !a.startsWith('--'));
const version = positional[0]?.trim();

if (!version) {
  console.error(
    'Usage: node test/compat/run-compat.mjs <prisma-version> [--runtime-dmmf | --prisma-dmmf]',
  );
  console.error('Example: node test/compat/run-compat.mjs 7.10.1 --runtime-dmmf');
  console.error('Example: node test/compat/run-compat.mjs 5.22.0');
  process.exit(1);
}

const majorMatch = /^(\d+)/.exec(version);
if (!majorMatch) {
  console.error(
    `Invalid Prisma version "${version}": expected semver starting with a major version number (e.g. 5.22.0, 6.6.0, 7.10.1, 8.0.0-rc.40)`,
  );
  process.exit(1);
}
const prismaMajor = Number(majorMatch[1]);
const useAdapterPg = prismaMajor >= 7;
const forceRuntimeDmmf = flags.has('--runtime-dmmf');
const forcePrismaDmmf = flags.has('--prisma-dmmf');
if (forceRuntimeDmmf && forcePrismaDmmf) {
  console.error('Cannot pass both --runtime-dmmf and --prisma-dmmf');
  process.exit(1);
}

const ADMIN_DATABASE_URL =
  process.env.DATABASE_URL_ADMIN ??
  'postgresql://postgres:postgres@localhost:5433/prisma_rls_test';
const APP_DATABASE_URL =
  process.env.DATABASE_URL_APP ??
  'postgresql://app_user:app_password@localhost:5433/prisma_rls_test';

const sanitizedVersion = version.replace(/[^a-zA-Z0-9.-]/g, '_');
const tmpDir = path.join(os.tmpdir(), `prisma-pg-rls-compat-${sanitizedVersion}`);

const datasourceBlock = useAdapterPg
  ? `datasource db {
  provider = "postgresql"
}`
  : `datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}`;

const SCHEMA_PRISMA = `generator client {
  provider = "prisma-client-js"
  output   = "./generated"
}

${datasourceBlock}

model Tenant {
  id        Int           @id @default(autoincrement())
  slug      String        @unique
  projects  Project[]
  tasks     Task[]
  metas     ProjectMeta[]
  auditLogs AuditLog[]
}

model Project {
  id       Int          @id @default(autoincrement())
  tenantId Int
  name     String
  tenant   Tenant       @relation(fields: [tenantId], references: [id], onDelete: Cascade)
  tasks    Task[]
  meta     ProjectMeta?

  @@index([tenantId])
}

model ProjectMeta {
  id        Int     @id @default(autoincrement())
  tenantId  Int
  projectId Int     @unique
  data      Json
  tenant    Tenant  @relation(fields: [tenantId], references: [id], onDelete: Cascade)
  project   Project @relation(fields: [projectId], references: [id], onDelete: Cascade)

  @@index([tenantId])
}

model Task {
  id        Int     @id @default(autoincrement())
  tenantId  Int
  projectId Int
  title     String
  tenant    Tenant  @relation(fields: [tenantId], references: [id], onDelete: Cascade)
  project   Project @relation(fields: [projectId], references: [id], onDelete: Cascade)

  @@index([tenantId])
  @@index([projectId])
}

model AuditLog {
  id       Int     @id @default(autoincrement())
  tenantId Int?
  action   String
  tenant   Tenant? @relation(fields: [tenantId], references: [id], onDelete: Cascade)

  @@index([tenantId])
}

model SystemConfig {
  id    Int    @id @default(autoincrement())
  key   String @unique
  value String
}
`;

const PRISMA_CONFIG_MJS = `export default {
  schema: './schema.prisma',
  datasource: {
    url: process.env.DATABASE_URL,
  },
};
`;

function runCmd(bin, args, options = {}) {
  const isWin = process.platform === 'win32';
  const resolvedBin = isWin && (bin === 'npm' || bin === 'npx') ? `${bin}.cmd` : bin;
  console.log(`\n$ ${resolvedBin} ${args.join(' ')}`);
  try {
    return execFileSync(resolvedBin, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: isWin && (bin === 'npm' || bin === 'npx'),
      ...options,
    });
  } catch (err) {
    const stdout = err?.stdout ? String(err.stdout) : '';
    const stderr = err?.stderr ? String(err.stderr) : '';
    const wrapped = new Error(
      `Command failed: ${resolvedBin} ${args.join(' ')}\n` +
        `Exit status: ${err?.status ?? 'unknown'}\n` +
        (stdout ? `STDOUT:\n${stdout}\n` : '') +
        (stderr ? `STDERR:\n${stderr}\n` : ''),
    );
    wrapped.cause = err;
    throw wrapped;
  }
}

function runLocalPrisma(prismaArgs, env) {
  const localCli = path.join(tmpDir, 'node_modules', 'prisma', 'build', 'index.js');
  if (fs.existsSync(localCli)) {
    return runCmd(process.execPath, [localCli, ...prismaArgs], {
      cwd: tmpDir,
      env,
    });
  }
  return runCmd('npx', ['--no-install', 'prisma', ...prismaArgs], {
    cwd: tmpDir,
    env,
  });
}

async function importGeneratedClient(generatedDir) {
  const files = fs.existsSync(generatedDir) ? fs.readdirSync(generatedDir) : [];
  console.log(`[compat] Generated files in ${generatedDir}:`, files);

  const candidates = ['index.js', 'index.mjs', 'client.js', 'client.mjs', 'default.js'];
  const entryName = candidates.find((name) => files.includes(name));
  if (!entryName) {
    throw new Error(
      `Could not locate generated Prisma client entry in ${generatedDir}. Found: ${files.join(', ')}`,
    );
  }

  const entryPath = path.join(generatedDir, entryName);
  const entryUrl = pathToFileURL(entryPath).href;

  let mod;
  try {
    mod = await import(entryUrl);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const looksLikeCjsInEsm =
      msg.includes('module is not defined') ||
      msg.includes('exports is not defined') ||
      msg.includes('require is not defined') ||
      msg.includes('CommonJS');
    const genPkgPath = path.join(generatedDir, 'package.json');
    if (looksLikeCjsInEsm && !fs.existsSync(genPkgPath)) {
      console.log(
        '[compat] Generated client emitted CommonJS inside ESM workspace; writing generated/package.json {"type":"commonjs"} and retrying import.',
      );
      fs.writeFileSync(genPkgPath, JSON.stringify({ type: 'commonjs' }, null, 2) + '\n', 'utf8');
      mod = await import(`${entryUrl}?cjs=1`);
    } else {
      throw err;
    }
  }

  const PrismaClient = mod.PrismaClient ?? mod.default?.PrismaClient;
  const Prisma = mod.Prisma ?? mod.default?.Prisma;
  if (!PrismaClient) {
    throw new Error(
      `Imported ${entryPath} but PrismaClient export was missing. Keys: ${Object.keys(mod).join(', ')}`,
    );
  }
  return { PrismaClient, Prisma, entryPath };
}

function serializeError(err, seen = new WeakSet()) {
  if (err === null || err === undefined) return err;
  if (typeof err !== 'object') return err;
  if (seen.has(err)) return '[Circular]';
  seen.add(err);

  if (Array.isArray(err)) {
    return err.map((item) => serializeError(item, seen));
  }

  const out = {};
  if (err instanceof Error) {
    out.name = err.name;
    out.constructorName = err.constructor?.name;
    out.message = err.message;
  }
  for (const key of Object.getOwnPropertyNames(err)) {
    if (key === 'stack') continue;
    try {
      out[key] = serializeError(err[key], seen);
    } catch {
      out[key] = '[Unreadable]';
    }
  }
  return out;
}

function extractErrorText(err) {
  return JSON.stringify(serializeError(err));
}

function getRawDmmfFields(dmmf, modelName) {
  if (!dmmf || typeof dmmf !== 'object') return null;
  let fields = null;
  if (Array.isArray(dmmf.datamodel?.models)) {
    const model = dmmf.datamodel.models.find((m) => m.name === modelName);
    fields = model?.fields ?? null;
  } else if (dmmf.models && typeof dmmf.models === 'object') {
    fields = dmmf.models[modelName]?.fields ?? null;
  }
  return Array.isArray(fields) ? fields : null;
}

function summarizeDmmfFields(dmmf, modelName) {
  const fields = getRawDmmfFields(dmmf, modelName);
  if (!fields) return null;
  return fields.map((f) => ({
    name: f.name,
    kind: f.kind,
    type: f.type,
    isList: f.isList,
    relationName: f.relationName,
    relationFromFields: f.relationFromFields,
    relationToFields: f.relationToFields,
  }));
}

let adminPrisma;
let appPrismaUnscoped;
let passed = 0;
let failed = 0;

async function runCheck(num, label, fn) {
  const tag = `[${num}/10] ${label}`;
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${tag}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL ${tag}`);
    console.error(err);
    throw err;
  }
}

try {
  console.log(`=== prisma-pg-rls Compatibility Runner: Prisma ${version} ===`);
  console.log(`[compat] Temp dir: ${tmpDir}`);

  // 3. Create isolated temp directory
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  // 4. Write minimal package.json and install Prisma + adapter-pg + pg
  fs.writeFileSync(
    path.join(tmpDir, 'package.json'),
    JSON.stringify(
      {
        name: 'compat-check',
        private: true,
        type: 'module',
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );

  const installPackages = [
    `prisma@${version}`,
    `@prisma/client@${version}`,
    ...(useAdapterPg ? [`@prisma/adapter-pg@${version}`] : []),
    'pg@^8.13.1',
  ];

  runCmd('npm', ['install', '--no-audit', '--no-fund', ...installPackages], {
    cwd: tmpDir,
  });

  // 5. Write schema.prisma (and prisma.config.mjs on Prisma 7+), generate client & push schema
  fs.writeFileSync(path.join(tmpDir, 'schema.prisma'), SCHEMA_PRISMA, 'utf8');
  if (useAdapterPg) {
    fs.writeFileSync(path.join(tmpDir, 'prisma.config.mjs'), PRISMA_CONFIG_MJS, 'utf8');
  }

  const prismaEnv = {
    ...process.env,
    DATABASE_URL: ADMIN_DATABASE_URL,
  };

  const generateArgs = useAdapterPg
    ? ['generate']
    : ['generate', '--schema=./schema.prisma'];
  const pushArgs = useAdapterPg
    ? ['db', 'push', '--force-reset']
    : ['db', 'push', '--schema=./schema.prisma', '--force-reset', '--skip-generate'];

  const genOut = runLocalPrisma(generateArgs, prismaEnv);
  if (genOut.trim()) console.log(genOut.trim());

  try {
    const pushOut = runLocalPrisma(pushArgs, prismaEnv);
    if (pushOut.trim()) console.log(pushOut.trim());
  } catch (pushErr) {
    console.warn(
      `[compat] Local prisma@${version} db push --force-reset failed; falling back to workspace npm run db:push.\n` +
        `${pushErr instanceof Error ? pushErr.message : String(pushErr)}`,
    );
    const fallbackOut = runCmd('npm', ['run', 'db:push'], {
      cwd: WORKSPACE_ROOT,
      env: prismaEnv,
    });
    if (fallbackOut.trim()) console.log(fallbackOut.trim());
  }

  // 7. Import pg from temp dir and apply RLS + cross-tenant triggers
  const tmpRequire = createRequire(path.join(tmpDir, 'package.json'));
  const pg = tmpRequire('pg');
  const { Client } = pg;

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
  const triggerSql = generateCrossTenantTriggerSql();

  const pgClient = new Client({ connectionString: ADMIN_DATABASE_URL });
  await pgClient.connect();
  try {
    await pgClient.query(rlsSql);
    await pgClient.query(`ALTER ROLE "app_user" LOGIN PASSWORD 'app_password';`);
    await pgClient.query(triggerSql);
    console.log('[compat] Applied RLS policies, app_user password, and cross-tenant triggers.');
  } finally {
    await pgClient.end();
  }

  // 8. Load generated PrismaClient (with @prisma/adapter-pg on Prisma 7+, datasources on Prisma <7)
  const { PrismaClient, Prisma, entryPath } = await importGeneratedClient(
    path.join(tmpDir, 'generated'),
  );
  console.log(`[compat] Loaded generated PrismaClient from ${entryPath}`);

  if (useAdapterPg) {
    const adapterShimPath = path.join(tmpDir, '_load-adapter-pg.mjs');
    fs.writeFileSync(adapterShimPath, `export * from '@prisma/adapter-pg';\n`, 'utf8');
    const adapterMod = await import(pathToFileURL(adapterShimPath).href);
    const PrismaPg = adapterMod.PrismaPg ?? adapterMod.default?.PrismaPg;
    if (!PrismaPg) {
      throw new Error(
        `Could not find PrismaPg export from @prisma/adapter-pg. Keys: ${Object.keys(adapterMod).join(', ')}`,
      );
    }

    const adminAdapter = new PrismaPg({ connectionString: ADMIN_DATABASE_URL });
    adminPrisma = new PrismaClient({ adapter: adminAdapter });

    const appAdapter = new PrismaPg({ connectionString: APP_DATABASE_URL });
    appPrismaUnscoped = new PrismaClient({ adapter: appAdapter });
  } else {
    adminPrisma = new PrismaClient({
      datasources: { db: { url: ADMIN_DATABASE_URL } },
    });
    appPrismaUnscoped = new PrismaClient({
      datasources: { db: { url: APP_DATABASE_URL } },
    });
  }

  // DMMF diagnostics & source selection
  const prismaDmmf = Prisma?.dmmf;
  const hasPrismaDmmf = Boolean(prismaDmmf);
  const runtimeDataModel = appPrismaUnscoped._runtimeDataModel;
  const hasRuntimeDataModel = Boolean(runtimeDataModel);
  console.log('[compat] Diagnostics:');
  console.log(`  - Prisma major: ${prismaMajor} (driver: ${useAdapterPg ? '@prisma/adapter-pg' : 'native engine'})`);
  console.log(`  - Prisma.dmmf present: ${hasPrismaDmmf}`);
  console.log(`  - appPrismaUnscoped._runtimeDataModel present: ${hasRuntimeDataModel}`);
  if (hasRuntimeDataModel && typeof runtimeDataModel === 'object') {
    console.log(
      `  - _runtimeDataModel top-level keys: ${JSON.stringify(Object.keys(runtimeDataModel))}`,
    );
  }

  const preferRuntimeDmmf = forceRuntimeDmmf || (!forcePrismaDmmf && prismaMajor >= 7);
  let dmmf;
  let dmmfLabel;

  if (forceRuntimeDmmf) {
    if (!runtimeDataModel) {
      throw new Error(
        `--runtime-dmmf was requested, but appPrismaUnscoped._runtimeDataModel is missing for Prisma ${version}!`,
      );
    }
    dmmf = runtimeDataModel;
    dmmfLabel = 'appPrismaUnscoped._runtimeDataModel';
  } else if (forcePrismaDmmf) {
    if (!prismaDmmf) {
      throw new Error(
        `--prisma-dmmf was requested, but Prisma.dmmf is missing for Prisma ${version}!`,
      );
    }
    dmmf = prismaDmmf;
    dmmfLabel = 'Prisma.dmmf';
  } else if (preferRuntimeDmmf && runtimeDataModel) {
    dmmf = runtimeDataModel;
    dmmfLabel = 'appPrismaUnscoped._runtimeDataModel';
  } else if (prismaDmmf) {
    dmmf = prismaDmmf;
    dmmfLabel = 'Prisma.dmmf';
  } else if (runtimeDataModel) {
    dmmf = runtimeDataModel;
    dmmfLabel = 'appPrismaUnscoped._runtimeDataModel';
  }

  if (!dmmf) {
    throw new Error(
      `No DMMF found for Prisma ${version}!\n` +
        `  Prisma keys: ${JSON.stringify(Object.keys(Prisma ?? {}))}\n` +
        `  appPrismaUnscoped keys: ${JSON.stringify(Object.keys(appPrismaUnscoped))}`,
    );
  }

  console.log(`  - DMMF source selected for 10-check suite: ${dmmfLabel}`);
  console.log(
    '  - Sample fields (Project):',
    JSON.stringify(summarizeDmmfFields(dmmf, 'Project')),
  );
  console.log(
    '  - Sample fields (Task):',
    JSON.stringify(summarizeDmmfFields(dmmf, 'Task')),
  );
  console.log(
    `  - Raw unfiltered Task.fields (${dmmfLabel}):`,
    JSON.stringify(getRawDmmfFields(dmmf, 'Task'), null, 2),
  );

  const rootModels = ['Project', 'ProjectMeta', 'Task'];
  const { prisma, prismaSystem, tenantTransaction, tenantBatch } = createTenantPrisma(
    appPrismaUnscoped,
    {
      dmmf,
      rootModels,
    },
  );

  // When both DMMF representations exist, verify the alternate source also initializes cleanly
  if (hasPrismaDmmf && hasRuntimeDataModel) {
    const altDmmf = dmmf === runtimeDataModel ? prismaDmmf : runtimeDataModel;
    const altLabel = dmmf === runtimeDataModel ? 'Prisma.dmmf' : 'appPrismaUnscoped._runtimeDataModel';
    console.log(
      `  - Raw unfiltered Task.fields (${altLabel}):`,
      JSON.stringify(getRawDmmfFields(altDmmf, 'Task'), null, 2),
    );
    const altResult = createTenantPrisma(appPrismaUnscoped, {
      dmmf: altDmmf,
      rootModels,
    });
    assert.ok(altResult.prisma && altResult.prismaSystem, `Expected ${altLabel} init to succeed`);
    console.log(`  - Alternate DMMF source (${altLabel}) also verified with createTenantPrisma().`);
  }

  // Shared seed state across checks
  let tenantA;
  let tenantB;
  let projectA;
  let projectB;

  console.log('\n=== Running 10 Compatibility Assertions ===');

  // 1. Startup Guard
  await runCheck(1, 'Startup Guard', async () => {
    const adminInspection = await inspectRls(adminPrisma);
    assert.ok(
      adminInspection.problems.length > 0,
      `Expected adminPrisma to have RLS problems, got: ${JSON.stringify(adminInspection)}`,
    );

    const appStartup = await assertRlsAtStartup(appPrismaUnscoped, {
      requirePolicies: true,
      maxAttempts: 1,
    });
    assert.equal(appStartup.role, 'app_user');
    assert.deepEqual(appStartup.problems, []);

    const missingTriggers = await loadMissingCrossTenantTriggers(appPrismaUnscoped);
    assert.deepEqual(missingTriggers, []);
  });

  // 2. Seed & ORM Tenant Isolation
  await runCheck(2, 'Seed & ORM Tenant Isolation', async () => {
    tenantA = await prismaSystem.tenant.create({ data: { slug: 'compat-tenant-a' } });
    tenantB = await prismaSystem.tenant.create({ data: { slug: 'compat-tenant-b' } });

    projectA = await prismaSystem.project.create({
      data: {
        name: 'Compat Alpha Project',
        tenantId: tenantA.id,
        tasks: {
          create: [{ title: 'Compat Alpha Task', tenantId: tenantA.id }],
        },
      },
    });

    projectB = await prismaSystem.project.create({
      data: {
        name: 'Compat Beta Project',
        tenantId: tenantB.id,
        tasks: {
          create: [{ title: 'Compat Beta Task', tenantId: tenantB.id }],
        },
      },
    });

    const rowsA = await runAsTenant(tenantA.id, () =>
      prisma.project.findMany({ orderBy: { id: 'asc' } }),
    );
    assert.deepEqual(
      rowsA.map((p) => p.id),
      [projectA.id],
    );
    assert.ok(rowsA.every((p) => p.tenantId === tenantA.id));

    const rowsB = await runAsTenant(tenantB.id, () =>
      prisma.project.findMany({ orderBy: { id: 'asc' } }),
    );
    assert.deepEqual(
      rowsB.map((p) => p.id),
      [projectB.id],
    );
    assert.ok(rowsB.every((p) => p.tenantId === tenantB.id));
  });

  // 3. Standalone Raw SQL Isolation
  await runCheck(3, 'Standalone Raw SQL Isolation', async () => {
    const rawA = await runAsTenant(tenantA.id, () =>
      prisma.$queryRaw`SELECT id, "tenantId" FROM "Project" ORDER BY id`,
    );
    assert.deepEqual(rawA, [{ id: projectA.id, tenantId: tenantA.id }]);

    const rawSys = await prismaSystem.$queryRaw`SELECT id, "tenantId" FROM "Project" ORDER BY id`;
    assert.deepEqual(
      rawSys.map((r) => r.id),
      [projectA.id, projectB.id],
    );
  });

  // 4. tenantTransaction Atomicity & __internalParams?.transaction Check
  await runCheck(
    4,
    'tenantTransaction Atomicity & __internalParams?.transaction Check',
    async () => {
      let txid1 = '';
      let txid2 = '';
      const rollbackName = 'Compat-Rollback-Project';

      await assert.rejects(
        () =>
          runAsTenant(tenantA.id, () =>
            tenantTransaction(async (tx) => {
              const first = await tx.$queryRaw`SELECT txid_current()::text AS txid`;
              const created = await tx.project.create({
                data: { name: rollbackName },
              });
              assert.equal(created.tenantId, tenantA.id);

              const second = await tx.$queryRaw`SELECT txid_current()::text AS txid`;
              txid1 = first[0]?.txid ?? '';
              txid2 = second[0]?.txid ?? '';

              throw new Error('force-compat-rollback');
            }),
          ),
        /force-compat-rollback/,
      );

      assert.notEqual(txid1, '', 'Expected non-empty txid_current()');
      assert.equal(
        txid1,
        txid2,
        `Expected both queries inside tenantTransaction to share txid_current(), got ${txid1} vs ${txid2}`,
      );

      const remaining = await prismaSystem.project.findMany({
        where: { name: rollbackName },
      });
      assert.deepEqual(remaining, []);
    },
  );

  // 5. Direct prisma.$transaction (Interactive & Batch) + tenantBatch + prismaSystem.$transaction
  await runCheck(
    5,
    'Direct prisma.$transaction (Interactive & Batch) + tenantBatch + prismaSystem.$transaction',
    async () => {
      // Interactive prisma.$transaction
      const interactiveRes = await runAsTenant(tenantA.id, () =>
        prisma.$transaction(async (tx) => {
          const settings = await tx.$queryRaw`
            SELECT current_setting('app.tenant_id', true) AS tid,
                   current_setting('app.system', true) AS sys
          `;
          const rawProjects = await tx.$queryRaw`
            SELECT id, "tenantId" FROM "Project" ORDER BY id
          `;
          const ormProjects = await tx.project.findMany({ orderBy: { id: 'asc' } });
          return { settings, rawProjects, ormProjects };
        }),
      );
      assert.deepEqual(interactiveRes.settings, [{ tid: String(tenantA.id), sys: 'off' }]);
      assert.deepEqual(
        interactiveRes.rawProjects.map((p) => p.id),
        [projectA.id],
      );
      assert.deepEqual(
        interactiveRes.ormProjects.map((p) => p.id),
        [projectA.id],
      );

      // Batch prisma.$transaction
      const [batchProjects, batchSettings] = await runAsTenant(tenantA.id, () =>
        prisma.$transaction([
          prisma.project.findMany({ orderBy: { id: 'asc' } }),
          prisma.$queryRaw`
            SELECT current_setting('app.tenant_id', true) AS tid,
                   current_setting('app.system', true) AS sys
          `,
        ]),
      );
      assert.deepEqual(
        batchProjects.map((p) => p.id),
        [projectA.id],
      );
      assert.deepEqual(batchSettings, [{ tid: String(tenantA.id), sys: 'off' }]);

      // tenantBatch
      const [tbProjects, tbSettings] = await runAsTenant(tenantA.id, () =>
        tenantBatch([
          prisma.project.findMany({ orderBy: { id: 'asc' } }),
          prisma.$queryRaw`
            SELECT current_setting('app.tenant_id', true) AS tid,
                   current_setting('app.system', true) AS sys
          `,
        ]),
      );
      assert.deepEqual(
        tbProjects.map((p) => p.id),
        [projectA.id],
      );
      assert.deepEqual(tbSettings, [{ tid: String(tenantA.id), sys: 'off' }]);

      // prismaSystem.$transaction (interactive)
      const sysInteractive = await prismaSystem.$transaction(async (tx) => {
        const settings = await tx.$queryRaw`
          SELECT current_setting('app.tenant_id', true) AS tid,
                 current_setting('app.system', true) AS sys
        `;
        const rawProjects = await tx.$queryRaw`
          SELECT id, "tenantId" FROM "Project" ORDER BY id
        `;
        return { settings, rawProjects };
      });
      assert.deepEqual(sysInteractive.settings, [{ tid: '', sys: 'on' }]);
      assert.deepEqual(
        sysInteractive.rawProjects.map((p) => p.id),
        [projectA.id, projectB.id],
      );

      // prismaSystem.$transaction (batch)
      const [sysBatchProjects, sysBatchSettings] = await prismaSystem.$transaction([
        prismaSystem.project.findMany({ orderBy: { id: 'asc' } }),
        prismaSystem.$queryRaw`
          SELECT current_setting('app.tenant_id', true) AS tid,
                 current_setting('app.system', true) AS sys
        `,
      ]);
      assert.deepEqual(
        sysBatchProjects.map((p) => p.id),
        [projectA.id, projectB.id],
      );
      assert.deepEqual(sysBatchSettings, [{ tid: '', sys: 'on' }]);
    },
  );

  // 6. Fail-Closed Context
  await runCheck(6, 'Fail-Closed Context', async () => {
    await assert.rejects(
      () => prisma.project.findMany(),
      /Tenant context missing or invalid/,
    );

    const rawNoContext = await prisma.$queryRaw`SELECT id, "tenantId" FROM "Project"`;
    assert.deepEqual(rawNoContext, []);
  });

  // 7. Nested Writes, createManyAndReturn, updateManyAndReturn, Conflicting Input & ProjectMeta.data
  await runCheck(
    7,
    'Nested Writes, createManyAndReturn, updateManyAndReturn, Conflicting Input & ProjectMeta.data',
    async () => {
      const created = await runAsTenant(tenantA.id, () =>
        prisma.project.create({
          data: {
            name: 'Compat Nested Project',
            tenantId: tenantB.id, // spoofed conflicting input should be stripped & overwritten
            tasks: {
              create: [
                { title: 'Nested-T1', tenantId: tenantB.id },
                { title: 'Nested-T2' },
              ],
            },
            meta: {
              create: {
                data: { env: 'compat' },
                tenantId: tenantB.id,
              },
            },
          },
          include: {
            tasks: { orderBy: { title: 'asc' } },
            meta: true,
          },
        }),
      );

      try {
        assert.equal(created.tenantId, tenantA.id);
        assert.equal(created.tasks.length, 2);
        assert.ok(created.tasks.every((t) => t.tenantId === tenantA.id));
        assert.ok(created.meta !== null);
        assert.equal(created.meta.tenantId, tenantA.id);
        assert.deepEqual(created.meta.data, { env: 'compat' });

        // task.createManyAndReturn injects tenantId (introduced in Prisma 5.14)
        let cmrIds;
        if (typeof prisma.task.createManyAndReturn === 'function') {
          const cmr = await runAsTenant(tenantA.id, () =>
            prisma.task.createManyAndReturn({
              data: [
                { title: 'CMR-1', projectId: created.id },
                { title: 'CMR-2', projectId: created.id, tenantId: tenantB.id },
              ],
            }),
          );
          assert.equal(cmr.length, 2);
          assert.ok(cmr.every((t) => t.tenantId === tenantA.id));
          cmrIds = cmr.map((t) => t.id);
          console.log('[compat] task.createManyAndReturn verified.');
        } else {
          console.log(
            `[compat] Skipping task.createManyAndReturn (not available in Prisma ${version}); verifying task.createMany instead.`,
          );
          const cm = await runAsTenant(tenantA.id, () =>
            prisma.task.createMany({
              data: [
                { title: 'CMR-1', projectId: created.id },
                { title: 'CMR-2', projectId: created.id, tenantId: tenantB.id },
              ],
            }),
          );
          assert.equal(cm.count, 2);
          const createdTasks = await runAsTenant(tenantA.id, () =>
            prisma.task.findMany({
              where: { projectId: created.id, title: { in: ['CMR-1', 'CMR-2'] } },
            }),
          );
          assert.equal(createdTasks.length, 2);
          assert.ok(createdTasks.every((t) => t.tenantId === tenantA.id));
          cmrIds = createdTasks.map((t) => t.id);
        }

        // task.updateManyAndReturn strips spoofed tenantId (introduced in Prisma 6.2)
        if (typeof prisma.task.updateManyAndReturn === 'function') {
          const umr = await runAsTenant(tenantA.id, () =>
            prisma.task.updateManyAndReturn({
              where: { id: { in: cmrIds } },
              data: {
                title: 'CMR-Updated',
                tenantId: tenantB.id,
              },
            }),
          );
          assert.equal(umr.length, 2);
          assert.ok(umr.every((t) => t.title === 'CMR-Updated'));
          assert.ok(umr.every((t) => t.tenantId === tenantA.id));
          console.log('[compat] task.updateManyAndReturn verified.');
        } else {
          console.log(
            `[compat] Skipping task.updateManyAndReturn (not available in Prisma ${version}); verifying task.updateMany instead.`,
          );
          const um = await runAsTenant(tenantA.id, () =>
            prisma.task.updateMany({
              where: { id: { in: cmrIds } },
              data: {
                title: 'CMR-Updated',
                tenantId: tenantB.id,
              },
            }),
          );
          assert.equal(um.count, 2);
          const updatedTasks = await runAsTenant(tenantA.id, () =>
            prisma.task.findMany({ where: { id: { in: cmrIds } } }),
          );
          assert.equal(updatedTasks.length, 2);
          assert.ok(updatedTasks.every((t) => t.title === 'CMR-Updated'));
          assert.ok(updatedTasks.every((t) => t.tenantId === tenantA.id));
        }

        // project.update with to-one meta: { update: { data: { v: 2 }, tenantId: tenantB.id } }
        const updatedProject = await runAsTenant(tenantA.id, () =>
          prisma.project.update({
            where: { id: created.id },
            data: {
              meta: {
                update: {
                  data: { v: 2 },
                  tenantId: tenantB.id,
                },
              },
            },
            include: { meta: true },
          }),
        );
        assert.ok(updatedProject.meta !== null);
        assert.deepEqual(updatedProject.meta.data, { v: 2 });
        assert.equal(updatedProject.meta.tenantId, tenantA.id);

        // Forward-relation checked create (clean + spoofed tenantId)
        const forwardTaskIds = [];
        try {
          const checkedClean = await runAsTenant(tenantA.id, () =>
            prisma.task.create({
              data: {
                title: 'Checked Forward Connect',
                project: { connect: { id: projectA.id } },
              },
            }),
          );
          forwardTaskIds.push(checkedClean.id);
          assert.equal(checkedClean.tenantId, tenantA.id);
          assert.equal(checkedClean.projectId, projectA.id);

          const checkedSpoofed = await runAsTenant(tenantA.id, () =>
            prisma.task.create({
              data: {
                title: 'Checked Forward Spoofed',
                tenantId: tenantB.id,
                project: { connect: { id: projectA.id } },
              },
            }),
          );
          forwardTaskIds.push(checkedSpoofed.id);
          assert.equal(checkedSpoofed.tenantId, tenantA.id);
          assert.equal(checkedSpoofed.projectId, projectA.id);
          console.log('[compat] Forward-relation checked task.create (clean & spoofed) verified.');
        } finally {
          if (forwardTaskIds.length > 0) {
            await prismaSystem.task.deleteMany({ where: { id: { in: forwardTaskIds } } });
          }
        }
      } finally {
        await prismaSystem.project.delete({ where: { id: created.id } });
      }
    },
  );

  // 8. Shared (AuditLog) & System-Only (SystemConfig) RLS
  await runCheck(8, 'Shared (AuditLog) & System-Only (SystemConfig) RLS', async () => {
    const platformLog = await prismaSystem.auditLog.create({
      data: { tenantId: null, action: 'compat.platform.boot' },
    });
    const logA = await prismaSystem.auditLog.create({
      data: { tenantId: tenantA.id, action: 'compat.tenant-a.event' },
    });
    const logB = await prismaSystem.auditLog.create({
      data: { tenantId: tenantB.id, action: 'compat.tenant-b.event' },
    });

    const visibleToA = await runAsTenant(tenantA.id, () =>
      prisma.auditLog.findMany({ orderBy: { id: 'asc' } }),
    );
    assert.deepEqual(
      visibleToA.map((r) => r.id),
      [platformLog.id, logA.id],
    );
    assert.ok(!visibleToA.some((r) => r.id === logB.id));

    // Tenant A cannot write SystemConfig
    await assert.rejects(() =>
      runAsTenant(tenantA.id, () =>
        prisma.systemConfig.create({
          data: { key: 'compat_tenant_forged', value: 'blocked' },
        }),
      ),
    );

    // runAsSystem can write and read SystemConfig
    const sysCfg = await runAsSystem(() =>
      prisma.systemConfig.create({
        data: { key: 'compat_sys_key', value: 'ok' },
      }),
    );
    assert.equal(sysCfg.key, 'compat_sys_key');
    assert.equal(sysCfg.value, 'ok');

    const sysRead = await runAsSystem(() =>
      prisma.systemConfig.findMany({ orderBy: { id: 'asc' } }),
    );
    assert.deepEqual(
      sysRead.map((r) => r.key),
      ['compat_sys_key'],
    );
  });

  // 9. Cross-Tenant FK Trigger (KT001) + Anti-Oracle
  await runCheck(9, 'Cross-Tenant FK Trigger (KT001) + Anti-Oracle', async () => {
    let crossTenantErr;
    try {
      await runAsTenant(tenantA.id, () =>
        prisma.task.create({
          data: {
            title: 'Compat Cross-Tenant FK Probe',
            projectId: projectB.id,
          },
        }),
      );
    } catch (err) {
      crossTenantErr = err;
    }
    assert.ok(crossTenantErr, 'Expected cross-tenant Task create to throw KT001');
    console.log(
      '[compat] KT001 error structure (cross-tenant FK):',
      JSON.stringify(serializeError(crossTenantErr), null, 2),
    );

    const crossTenantText = extractErrorText(crossTenantErr);
    assert.ok(
      crossTenantText.includes('KT001'),
      `Expected cross-tenant error to include KT001, got: ${crossTenantText}`,
    );
    assert.ok(
      crossTenantText.includes('cross_tenant_reference'),
      `Expected cross-tenant error to include cross_tenant_reference, got: ${crossTenantText}`,
    );
    assert.ok(
      !crossTenantText.includes('23503') && !crossTenantText.includes('P2003'),
      `Cross-tenant error leaked FK violation code: ${crossTenantText}`,
    );

    let nonExistentErr;
    try {
      await runAsTenant(tenantA.id, () =>
        prisma.task.create({
          data: {
            title: 'Compat Non-Existent FK Probe',
            projectId: 999999,
          },
        }),
      );
    } catch (err) {
      nonExistentErr = err;
    }
    assert.ok(nonExistentErr, 'Expected non-existent parent Task create to throw KT001');
    console.log(
      '[compat] KT001 error structure (non-existent FK):',
      JSON.stringify(serializeError(nonExistentErr), null, 2),
    );

    const nonExistentText = extractErrorText(nonExistentErr);
    assert.ok(
      nonExistentText.includes('KT001'),
      `Expected non-existent parent error to include KT001, got: ${nonExistentText}`,
    );
    assert.ok(
      nonExistentText.includes('cross_tenant_reference'),
      `Expected non-existent parent error to include cross_tenant_reference, got: ${nonExistentText}`,
    );
    assert.ok(
      !nonExistentText.includes('23503') && !nonExistentText.includes('P2003'),
      `Non-existent parent error leaked FK violation code: ${nonExistentText}`,
    );
  });

  // 10. Concurrent Pool Isolation
  await runCheck(
    10,
    `Concurrent Pool Isolation (${useAdapterPg ? '@prisma/adapter-pg' : 'native engine'})`,
    async () => {
    const tasks = Array.from({ length: 20 }, (_, idx) => {
      const mode = idx % 3;

      if (mode === 0) {
        return runAsTenant(tenantA.id, async () => {
          const orm = await prisma.project.findMany({ orderBy: { id: 'asc' } });
          const raw = await prisma.$queryRaw`
            SELECT id, "tenantId" FROM "Project" ORDER BY id
          `;
          const settings = await prisma.$queryRaw`
            SELECT current_setting('app.tenant_id', true) AS tid,
                   current_setting('app.system', true) AS sys
          `;
          assert.deepEqual(
            orm.map((p) => p.id),
            [projectA.id],
          );
          assert.deepEqual(raw, [{ id: projectA.id, tenantId: tenantA.id }]);
          assert.deepEqual(settings, [{ tid: String(tenantA.id), sys: 'off' }]);
        });
      }

      if (mode === 1) {
        return runAsTenant(tenantB.id, async () => {
          const orm = await prisma.project.findMany({ orderBy: { id: 'asc' } });
          const raw = await prisma.$queryRaw`
            SELECT id, "tenantId" FROM "Project" ORDER BY id
          `;
          const settings = await prisma.$queryRaw`
            SELECT current_setting('app.tenant_id', true) AS tid,
                   current_setting('app.system', true) AS sys
          `;
          assert.deepEqual(
            orm.map((p) => p.id),
            [projectB.id],
          );
          assert.deepEqual(raw, [{ id: projectB.id, tenantId: tenantB.id }]);
          assert.deepEqual(settings, [{ tid: String(tenantB.id), sys: 'off' }]);
        });
      }

      return runAsSystem(async () => {
        const orm = await prisma.project.findMany({ orderBy: { id: 'asc' } });
        const raw = await prisma.$queryRaw`
          SELECT id, "tenantId" FROM "Project" ORDER BY id
        `;
        const settings = await prisma.$queryRaw`
          SELECT current_setting('app.tenant_id', true) AS tid,
                 current_setting('app.system', true) AS sys
        `;
        assert.deepEqual(
          orm.map((p) => p.id),
          [projectA.id, projectB.id],
        );
        assert.deepEqual(
          raw.map((r) => r.id),
          [projectA.id, projectB.id],
        );
        assert.deepEqual(settings, [{ tid: '', sys: 'on' }]);
      });
    });

    await Promise.all(tasks);
  });

  console.log(`\n=== ALL ${passed}/10 CHECKS PASSED for Prisma ${version} ===`);
} catch (err) {
  console.error(`\n=== COMPAT RUN FAILED for Prisma ${version} (${passed} passed, ${failed} failed) ===`);
  if (failed === 0) {
    console.error(err);
  }
  process.exitCode = 1;
} finally {
  if (adminPrisma) {
    await adminPrisma.$disconnect().catch((err) => {
      console.warn('[compat] Warning disconnecting adminPrisma:', err);
    });
  }
  if (appPrismaUnscoped) {
    await appPrismaUnscoped.$disconnect().catch((err) => {
      console.warn('[compat] Warning disconnecting appPrismaUnscoped:', err);
    });
  }
  if (process.env.KEEP_COMPAT_TMP === '1') {
    console.log(`[compat] Keeping temp dir (KEEP_COMPAT_TMP=1): ${tmpDir}`);
  } else {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
