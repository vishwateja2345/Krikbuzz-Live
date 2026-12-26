import type { Db } from '../db';
import { badRequest } from '../errors';
import type { Role, UserDTO } from '../../shared/types';

export interface User {
  id: string;
  email: string;
  name: string;
  role: Role;
  createdAt: Date;
}

interface UserRow {
  id: string;
  email: string;
  name: string;
  role: Role;
  created_at: Date;
  password_hash?: string;
}

const toUser = (r: UserRow): User => ({ id: r.id, email: r.email, name: r.name, role: r.role, createdAt: r.created_at });

export function toUserDTO(u: User): UserDTO {
  return { id: u.id, email: u.email, name: u.name, role: u.role, createdAt: u.createdAt.toISOString() };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class UserRepo {
  private readonly cache = new Map<string, { user: User; expires: number }>();

  constructor(
    private readonly db: Db,
    private readonly cacheMs = 10_000,
    private readonly maxCached = 10_000,
  ) {}

  /** Returns null when the e-mail is already registered (case-insensitive). */
  async create(input: { email: string; name: string; passwordHash: string; role?: Role }): Promise<User | null> {
    // Postgres cannot store NUL in text: answer 400 here instead of failing with a database error (500).
    if (input.email.includes('\u0000') || input.name.includes('\u0000')) throw badRequest('Name and e-mail cannot contain NUL characters', 'invalid_input');
    const { rows } = await this.db.query<UserRow>(
      `insert into users (email, name, password_hash, role) values ($1, $2, $3, $4)
       on conflict ((lower(email))) do nothing
       returning id, email, name, role, created_at`,
      [input.email, input.name, input.passwordHash, input.role ?? 'fan'],
    );
    return rows[0] ? toUser(rows[0]) : null;
  }

  async findAuthByEmail(email: string): Promise<(User & { passwordHash: string }) | null> {
    const { rows } = await this.db.query<UserRow>(
      'select id, email, name, role, created_at, password_hash from users where lower(email) = lower($1)',
      [email],
    );
    const r = rows[0];
    return r ? { ...toUser(r), passwordHash: r.password_hash! } : null;
  }

  /** Cached for a few seconds: the auth hook calls this on every authenticated request. */
  async findById(id: string): Promise<User | null> {
    // A malformed id (e.g. from a foreign token) would make Postgres raise instead of answering "no such user".
    if (!UUID_RE.test(id)) return null;
    const hit = this.cache.get(id);
    if (hit && hit.expires > Date.now()) return hit.user;
    const { rows } = await this.db.query<UserRow>('select id, email, name, role, created_at from users where id = $1', [id]);
    const user = rows[0] ? toUser(rows[0]) : null;
    if (user) {
      this.cache.set(id, { user, expires: Date.now() + this.cacheMs });
      if (this.cache.size > this.maxCached) this.evict();
    } else this.cache.delete(id);
    return user;
  }

  /** Drops expired entries and, if the cache is still too big, the oldest ones: it must not grow with every user ever seen. */
  private evict(): void {
    const now = Date.now();
    for (const [id, e] of this.cache) if (e.expires <= now) this.cache.delete(id);
    for (const id of this.cache.keys()) {
      if (this.cache.size <= this.maxCached * 0.9) break;
      this.cache.delete(id);
    }
  }

  invalidate(id: string): void {
    this.cache.delete(id);
  }

  /** Creates the admin on first boot, or promotes an existing account. The password of an existing account is never touched. */
  async ensureAdmin(email: string, name: string, passwordHash: () => Promise<string>): Promise<User> {
    const existing = await this.findAuthByEmail(email);
    if (existing) {
      if (existing.role !== 'admin') {
        await this.db.query("update users set role = 'admin' where id = $1", [existing.id]);
        this.invalidate(existing.id);
      }
      return { ...existing, role: 'admin' };
    }
    const created = await this.create({ email, name, passwordHash: await passwordHash(), role: 'admin' });
    if (created) return created;
    const again = await this.findAuthByEmail(email);
    return again!;
  }

  async count(): Promise<number> {
    const { rows } = await this.db.query<{ c: number }>('select count(*)::int as c from users');
    return rows[0]!.c;
  }
}
