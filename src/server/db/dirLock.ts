import { closeSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { hostname } from 'node:os';
import { resolve } from 'node:path';

/** Locks held by this process. */
const heldHere = new Set<string>();

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * PGlite has no lock of its own: two processes that open the same folder corrupt it. The lock file sits next to the data
 * folder and names its owner. One left behind by a crash is taken over; on another host (a new container on the same
 * volume) the old owner cannot be checked, and it is gone, because such a volume has one writer.
 */
export function lockDataDir(dir: string): () => void {
  const path = `${resolve(dir)}.lock`;
  const mine = `${process.pid} ${hostname()}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(path, 'wx');
      writeSync(fd, mine);
      closeSync(fd);
      heldHere.add(path);
      return () => {
        if (!heldHere.delete(path)) return;
        try {
          if (readFileSync(path, 'utf8') === mine) unlinkSync(path);
        } catch {
          /* already gone */
        }
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    let owner = '';
    try {
      owner = readFileSync(path, 'utf8');
    } catch {
      continue; // released between the two calls
    }
    const [pid, host] = owner.split(' ');
    // Containers reuse low process ids: our own pid in the file is a leftover, unless this very process holds it.
    const held = host === hostname() && Number(pid) > 0 && (Number(pid) === process.pid ? heldHere.has(path) : alive(Number(pid)));
    if (held) {
      throw new Error(`The embedded database in ${resolve(dir)} is in use by process ${pid}. Stop that server, set PGLITE_DIR to another folder, or set DATABASE_URL to share one PostgreSQL.`);
    }
    try {
      unlinkSync(path);
    } catch {
      /* another starter removed it first */
    }
  }
  throw new Error(`Could not lock the embedded database in ${resolve(dir)}; another server is starting on it.`);
}
