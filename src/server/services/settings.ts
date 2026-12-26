import { randomBytes } from 'node:crypto';
import type { Queryable } from '../db';

/** Reads a setting, creating it on first use. Racing instances converge on the single stored value. */
export async function getOrCreateSetting(db: Queryable, key: string, create: () => string): Promise<string> {
  const existing = await db.query<{ value: string }>('select value from app_settings where key = $1', [key]);
  if (existing.rows[0]) return existing.rows[0].value;
  await db.query('insert into app_settings (key, value) values ($1, $2) on conflict (key) do nothing', [key, create()]);
  const { rows } = await db.query<{ value: string }>('select value from app_settings where key = $1', [key]);
  return rows[0]!.value;
}

export function randomSecret(bytes = 48): string {
  return randomBytes(bytes).toString('base64url');
}
