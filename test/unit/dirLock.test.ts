import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDb } from '../../src/server/db';
import { lockDataDir } from '../../src/server/db/dirLock';

let root: string;
let dir: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kb-lock-'));
  dir = join(root, 'pg');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('embedded database lock', () => {
  it('refuses a second opener while the first is running, and allows it after close', async () => {
    const open = () => createDb({ databaseUrl: undefined, databaseSsl: false, dbPoolMax: 1, pgliteDir: dir });
    const first = await open();
    await first.exec('create table t (n int); insert into t values (7)');
    await expect(open()).rejects.toThrow(/in use by process \d+.*PGLITE_DIR/);
    await first.close();
    const again = await open();
    expect((await again.query<{ n: number }>('select n from t')).rows).toEqual([{ n: 7 }]);
    await again.close();
    expect(existsSync(`${dir}.lock`)).toBe(false);
  });

  it('respects a lock held by another live process, and takes it over once that process has died', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
    const gone = new Promise((r) => child.once('exit', r));
    writeFileSync(`${dir}.lock`, `${child.pid} ${hostname()}`);
    expect(() => lockDataDir(dir)).toThrow(`in use by process ${child.pid}`);
    child.kill('SIGKILL');
    await gone;
    const unlock = lockDataDir(dir);
    expect(readFileSync(`${dir}.lock`, 'utf8')).toBe(`${process.pid} ${hostname()}`);
    unlock();
  });

  it.each([['a restarted container with the same process id', () => `${process.pid} ${hostname()}`], ['a previous container', () => '1 old-container'], ['an empty file from a crash', () => '']])('takes over a leftover from %s', (_n, content) => {
    writeFileSync(`${dir}.lock`, content());
    lockDataDir(dir)();
    expect(existsSync(`${dir}.lock`)).toBe(false);
  });
});
