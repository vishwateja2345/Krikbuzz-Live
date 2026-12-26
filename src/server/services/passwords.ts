import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';

const N = 16384;
const R = 8;
const P = 1;
const KEYLEN = 64;

// Leave libuv workers available for compression and DNS during sign-up bursts.
const pending: Array<() => void> = [];
let active = 0;
async function scrypt(password: string, salt: Buffer, n = N, r = R, p = P, keylen = KEYLEN): Promise<Buffer> {
  if (active >= 2) await new Promise<void>(resume => pending.push(resume));
  else active++;
  return new Promise<Buffer>((resolve, reject) => {
    scryptCb(password.normalize('NFKC'), salt, keylen, { N: n, r, p, maxmem: 64 * 1024 * 1024 }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  }).finally(() => {
    const next = pending.shift();
    if (next) next();
    else active--;
  });
}

/** scrypt$N$r$p$salt$hash - parameters are stored so they can be raised later without breaking old hashes. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt);
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, salt, hash] = parts as [string, string, string, string, string, string];
  try {
    const expected = Buffer.from(hash, 'base64');
    // A truncated or empty hash must never be derivable (scrypt happily derives a 0-byte key, which would match "").
    if (expected.length < 16) return false;
    const key = await scrypt(password, Buffer.from(salt, 'base64'), Number(n), Number(r), Number(p), expected.length);
    return key.length === expected.length && timingSafeEqual(key, expected);
  } catch {
    // Parameters scrypt refuses (a corrupted or foreign hash) mean "wrong password", not a server error.
    return false;
  }
}

let dummy: Promise<string> | undefined;

/** Verifies against a throwaway hash so unknown e-mails cost the same time as wrong passwords (no user enumeration by timing). */
export async function burnPasswordCheck(password: string): Promise<void> {
  dummy ??= hashPassword('krikbuzz-dummy-password');
  await verifyPassword(password, await dummy);
}
