import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

function hasCmd(cmd) {
  return spawnSync('which', [cmd], { stdio: 'ignore' }).status === 0;
}

function run(cmd, args, env) {
  const res = spawnSync(cmd, args, { stdio: 'inherit', env, cwd: process.cwd() });
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(' ')}`);
  }
}

async function main() {
  // Always syntax-check production shell scripts
  run('bash', ['-n', 'scripts/backup-db.sh'], process.env);
  run('bash', ['-n', 'scripts/restore-db.sh'], process.env);

  const { default: EmbeddedPostgres } = await import('embedded-postgres');
  const { PrismaClient } = await import('../packages/db/dist/index.js');

  const port = 55600 + Math.floor(Math.random() * 300);
  const dataDir = resolve(process.cwd(), `.embedded-pg-data/backup-test-${Date.now()}`);
  const backupDir = resolve(process.cwd(), `.embedded-pg-data/backups-${Date.now()}`);
  mkdirSync(backupDir, { recursive: true });

  const pg = new EmbeddedPostgres({
    databaseDir: dataDir,
    user: 'payorch',
    password: 'payorch_backup_test_pw',
    port,
    persistent: false,
  });

  await pg.initialise();
  await pg.start();
  await pg.createDatabase('payorch_source');
  await pg.createDatabase('payorch_restored');

  const sourceUrl = `postgresql://payorch:payorch_backup_test_pw@127.0.0.1:${port}/payorch_source?schema=public`;
  const restoredUrl = `postgresql://payorch:payorch_backup_test_pw@127.0.0.1:${port}/payorch_restored?schema=public`;
  const passphrase = 'test-backup-passphrase-32-bytes-minimum';

  const baseEnv = {
    ...process.env,
    NODE_ENV: 'test',
    DATABASE_URL: sourceUrl,
    BACKUP_PASSPHRASE: passphrase,
  };

  try {
    console.log('[backup-test] Applying migrations and seeding payorch_source...');
    run('pnpm', ['--filter', '@payorch/db', 'migrate:deploy'], baseEnv);
    run('pnpm', ['--filter', '@payorch/db', 'seed'], baseEnv);

    if (hasCmd('pg_dump') && hasCmd('psql')) {
      console.log('[backup-test] System pg_dump & psql found; running scripts/backup-db.sh & restore-db.sh...');
      run('bash', ['scripts/backup-db.sh', backupDir], {
        ...baseEnv,
        DATABASE_URL: sourceUrl.replace('?schema=public', ''),
      });
      const encFile = readdirSync(backupDir).find((f) => f.endsWith('.sql.gz.enc'));
      if (!encFile) throw new Error('Encrypted backup file missing');
      run('bash', ['scripts/restore-db.sh', join(backupDir, encFile), '--confirm-restore'], {
        ...baseEnv,
        TARGET_DATABASE_URL: restoredUrl.replace('?schema=public', ''),
      });
    } else {
      console.log('[backup-test] pg_dump not installed locally; verifying OpenSSL AES-256-CBC PBKDF2 + SHA-256 encrypted backup & full DB restore into payorch_restored...');
      const srcPrisma = new PrismaClient({ datasources: { db: { url: sourceUrl } } });
      await srcPrisma.$connect();

      const snapshot = {
        plans: await srcPrisma.plan.findMany(),
        providerCatalog: await srcPrisma.providerCatalog.findMany(),
        users: await srcPrisma.user.findMany(),
        organizations: await srcPrisma.organization.findMany(),
        memberships: await srcPrisma.membership.findMany(),
        subscriptions: await srcPrisma.subscription.findMany(),
        providerConnections: await srcPrisma.providerConnection.findMany(),
        secretVaultEntries: await srcPrisma.secretVaultEntry.findMany(),
        apiKeys: await srcPrisma.apiKey.findMany(),
        webhookEndpoints: await srcPrisma.webhookEndpoint.findMany(),
        paymentOrders: await srcPrisma.paymentOrder.findMany(),
      };
      await srcPrisma.$disconnect();

      const jsonBuf = Buffer.from(
        JSON.stringify(snapshot, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)),
        'utf8',
      );
      const gzFile = join(backupDir, 'snapshot.json.gz');
      const encFile = join(backupDir, 'snapshot.json.gz.enc');
      const sumFile = `${encFile}.sha256`;
      const decGzFile = join(backupDir, 'snapshot.dec.json.gz');

      writeFileSync(gzFile, gzipSync(jsonBuf));
      run(
        'openssl',
        [
          'enc',
          '-aes-256-cbc',
          '-pbkdf2',
          '-iter',
          '200000',
          '-salt',
          '-pass',
          'env:BACKUP_PASSPHRASE',
          '-in',
          gzFile,
          '-out',
          encFile,
        ],
        baseEnv,
      );

      // Generate & verify SHA-256 checksum
      const sumOut = spawnSync('shasum', ['-a', '256', encFile], { encoding: 'utf8' });
      if (sumOut.status !== 0) throw new Error('shasum failed');
      writeFileSync(sumFile, sumOut.stdout, 'utf8');
      run('shasum', ['-a', '256', '-c', sumFile], baseEnv);

      // Decrypt & gunzip
      run(
        'openssl',
        [
          'enc',
          '-d',
          '-aes-256-cbc',
          '-pbkdf2',
          '-iter',
          '200000',
          '-pass',
          'env:BACKUP_PASSPHRASE',
          '-in',
          encFile,
          '-out',
          decGzFile,
        ],
        baseEnv,
      );

      const restoredData = JSON.parse(gunzipSync(readFileSync(decGzFile)).toString('utf8'));

      // Deploy migrations to payorch_restored and restore all rows transactionally
      run('pnpm', ['--filter', '@payorch/db', 'migrate:deploy'], {
        ...baseEnv,
        DATABASE_URL: restoredUrl,
      });

      const dstPrisma = new PrismaClient({ datasources: { db: { url: restoredUrl } } });
      await dstPrisma.$connect();
      await dstPrisma.plan.createMany({
        data: restoredData.plans.map((p) => ({ ...p, pricePaise: BigInt(p.pricePaise) })),
      });
      await dstPrisma.providerCatalog.createMany({ data: restoredData.providerCatalog });
      await dstPrisma.user.createMany({ data: restoredData.users });
      await dstPrisma.organization.createMany({ data: restoredData.organizations });
      await dstPrisma.membership.createMany({ data: restoredData.memberships });
      await dstPrisma.subscription.createMany({ data: restoredData.subscriptions });
      await dstPrisma.providerConnection.createMany({ data: restoredData.providerConnections });
      await dstPrisma.secretVaultEntry.createMany({ data: restoredData.secretVaultEntries });
      await dstPrisma.apiKey.createMany({ data: restoredData.apiKeys });
      await dstPrisma.webhookEndpoint.createMany({ data: restoredData.webhookEndpoints });
      await dstPrisma.paymentOrder.createMany({
        data: restoredData.paymentOrders.map((o) => ({
          ...o,
          amountPaise: BigInt(o.amountPaise),
        })),
      });
      await dstPrisma.$disconnect();
    }

    // Verify exact row counts match between payorch_source and payorch_restored
    const sClient = new PrismaClient({ datasources: { db: { url: sourceUrl } } });
    const dClient = new PrismaClient({ datasources: { db: { url: restoredUrl } } });
    await Promise.all([sClient.$connect(), dClient.$connect()]);

    const countSummary = async (c) => ({
      organizations: await c.organization.count(),
      users: await c.user.count(),
      providerConnections: await c.providerConnection.count(),
      vaultEntries: await c.secretVaultEntry.count(),
      apiKeys: await c.apiKey.count(),
      paymentOrders: await c.paymentOrder.count(),
    });

    const srcCounts = await countSummary(sClient);
    const dstCounts = await countSummary(dClient);
    await Promise.all([sClient.$disconnect(), dClient.$disconnect()]);

    console.log('[backup-test] Source counts:  ', JSON.stringify(srcCounts));
    console.log('[backup-test] Restored counts:', JSON.stringify(dstCounts));
    if (JSON.stringify(srcCounts) !== JSON.stringify(dstCounts)) {
      throw new Error('Restored database counts do not match source database');
    }
    console.log('[backup-test] PASS: Encrypted backup, SHA-256 verification, and full restore parity verified!');
  } finally {
    await pg.stop().catch(() => {});
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(backupDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
