import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { resolve } from 'node:path';
import net from 'node:net';

async function isTcpOpen(host, port) {
  return new Promise((resolvePromise) => {
    const socket = net.createConnection({ host, port });
    socket.setTimeout(1000);
    socket.once('connect', () => {
      socket.destroy();
      resolvePromise(true);
    });
    socket.once('error', () => {
      socket.destroy();
      resolvePromise(false);
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolvePromise(false);
    });
  });
}

function runCmd(cmd, args, env) {
  const res = spawnSync(cmd, args, {
    stdio: 'inherit',
    env,
    cwd: process.cwd(),
  });
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(' ')}`);
  }
}

async function main() {
  let pg = null;
  let dataDir = null;
  let databaseUrl = process.env.DATABASE_URL;

  let externalPgReady = false;
  if (databaseUrl) {
    try {
      const parsed = new URL(databaseUrl);
      externalPgReady = await isTcpOpen(parsed.hostname, Number(parsed.port || 5432));
    } catch {
      externalPgReady = false;
    }
  }

  if (!externalPgReady) {
    console.log('[test-harness] No running PostgreSQL detected; starting embedded-postgres...');
    const { default: EmbeddedPostgres } = await import('embedded-postgres');
    const port = 55432 + Math.floor(Math.random() * 500);
    dataDir = resolve(process.cwd(), `.embedded-pg-data/run-${Date.now()}`);
    pg = new EmbeddedPostgres({
      databaseDir: dataDir,
      user: 'payorch',
      password: 'payorch_test_password',
      port,
      persistent: false,
    });
    await pg.initialise();
    await pg.start();
    await pg.createDatabase('payorch_test');
    databaseUrl = `postgresql://payorch:payorch_test_password@127.0.0.1:${port}/payorch_test?schema=public`;
    console.log(`[test-harness] Embedded PostgreSQL ready on port ${port}`);
  } else {
    console.log('[test-harness] Using configured external DATABASE_URL');
  }

  const testEnv = {
    ...process.env,
    NODE_ENV: 'test',
    DATABASE_URL: databaseUrl,
    QUEUE_DRIVER: 'memory',
    APP_BASE_URL: 'https://gateway.example',
    APP_BRAND_NAME: 'PayOrch',
    ALLOW_MOCK_PROVIDER: 'true',
    ALLOW_LOCALHOST_REDIRECT_IN_SANDBOX: 'true',
  };

  try {
    console.log('[test-harness] Building @payorch/contracts, @payorch/db, @payorch/api, and @payorch/worker...');
    runCmd('pnpm', ['--filter', '@payorch/contracts', 'build'], testEnv);
    runCmd('pnpm', ['--filter', '@payorch/db', 'build'], testEnv);
    runCmd('pnpm', ['--filter', '@payorch/api', 'build'], testEnv);
    runCmd('pnpm', ['--filter', '@payorch/worker', 'build'], testEnv);
    console.log('[test-harness] Deploying Prisma migrations...');
    runCmd('pnpm', ['--filter', '@payorch/db', 'migrate:deploy'], testEnv);
    console.log('[test-harness] Running deterministic sandbox seed...');
    runCmd('pnpm', ['--filter', '@payorch/db', 'seed'], testEnv);
    console.log('[test-harness] Running API integration test suite...');
    runCmd('pnpm', ['--filter', '@payorch/api', 'test:integration'], testEnv);
  } finally {
    if (pg) {
      await pg.stop().catch(() => {});
    }
    if (dataDir) {
      rmSync(dataDir, { recursive: true, force: true });
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
