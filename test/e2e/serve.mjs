// Starts the built app for the browser tests on a fresh, throwaway embedded database. Playwright's webServer runs this.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const port = process.env.E2E_PORT ?? '8197';
const dataDir = mkdtempSync(join(tmpdir(), 'krikbuzz-e2e-'));
const cleanup = () => rmSync(dataDir, { recursive: true, force: true });

if (!process.env.E2E_SKIP_BUILD) {
  const build = spawnSync('npm', ['run', 'build'], { stdio: 'inherit', shell: process.platform === 'win32' });
  if (build.status !== 0) {
    cleanup();
    process.exit(build.status ?? 1);
  }
}

const server = spawn(process.execPath, ['dist/server/index.js'], {
  stdio: 'inherit',
  env: {
    ...process.env,
    NODE_ENV: 'production',
    HOST: '127.0.0.1',
    PORT: port,
    PGLITE_DIR: dataDir,
    DATABASE_URL: '',
    REDIS_URL: '',
    // "none" keeps every provider out, whatever keys a developer's shell or .env holds.
    LLM_PROVIDERS: 'none',
    JWT_SECRET: 'e2e-only-secret-e2e-only-secret-0123456789',
    ADMIN_EMAIL: 'admin@e2e.test',
    ADMIN_PASSWORD: 'e2e-admin-password',
    // 50 overs: a game cannot end and roll over while the suite runs.
    SIM_OVERS: '50',
    SIM_INTERVAL_MS: process.env.E2E_SIM_INTERVAL_MS ?? '700',
    LOG_LEVEL: 'warn',
  },
});

let stopping = false;
const stop = (signal) => {
  if (stopping) return;
  stopping = true;
  server.kill(signal);
};
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => stop(signal));
server.on('exit', (code) => {
  cleanup();
  process.exit(stopping ? 0 : (code ?? 1));
});
