import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ModerationService, type ModerationVerdict } from '../../src/server/ai/moderation';
import type { Config } from '../../src/server/config';
import type { Db } from '../../src/server/db';
import { AppError } from '../../src/server/errors';
import { ChatService, MAX_CHAT_LENGTH, sanitizeChat } from '../../src/server/services/chat';
import type { MatchService } from '../../src/server/services/matches';
import { MemoryLimiter, type Limiter } from '../../src/server/services/rateLimit';
import { createTestDb, makeUser, seedMatch, silentLog, sleep, uniqueMatchId } from '../helpers/db';

let db: Db;
const limiters: Limiter[] = [];
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db.close();
});
afterEach(async () => {
  for (const l of limiters.splice(0)) await l.close();
});

class SpyLimiter extends MemoryLimiter {
  released: Array<{ key: string; token: string }> = [];
  roomReleased: Array<{ key: string; token: string }> = [];
  override async release(key: string, token: string): Promise<void> {
    (key.startsWith('chat-room:') ? this.roomReleased : this.released).push({ key, token });
    return super.release(key, token);
  }
}

const ALLOWED: ModerationVerdict = { allowed: true, category: 'none', reason: 'ok', source: 'rules', llmChecked: false };
const BLOCKED: ModerationVerdict = { allowed: false, category: 'harassment', reason: 'personal abuse or harassment', source: 'rules', llmChecked: false };
const fakeModeration = (fn: (text: string) => ModerationVerdict | Promise<ModerationVerdict>) => ({ check: async (t: string) => fn(t) }) as unknown as ModerationService;
const rulesOnly = new ModerationService(null, 3000, silentLog);

async function setup(opts: { moderation?: ModerationService; chatLimit?: number } = {}) {
  const s = await seedMatch(db, uniqueMatchId('c'), opts.chatLimit ? { cfg: { limits: { chatLimit: opts.chatLimit } } } : {});
  const limiter = new SpyLimiter();
  limiters.push(limiter);
  const chat = new ChatService(s.cfg, db, s.matches, limiter, opts.moderation ?? fakeModeration(() => ALLOWED), silentLog);
  const user = await makeUser(db, 'Fan One');
  return { s, chat, limiter, user, id: s.matchId };
}

async function appError(p: Promise<unknown>): Promise<AppError> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(AppError);
  return err as AppError;
}

const stored = async (id: string) => (await db.query<{ n: number }>('select count(*)::int as n from chat_messages where match_id = $1', [id])).rows[0]!.n;

describe('sanitizeChat', () => {
  it('collapses whitespace and trims', () => {
    expect(sanitizeChat('  a   b\t\n c \r\n')).toBe('a b c');
    expect(sanitizeChat('a\u00a0\u2003b')).toBe('a b');
    expect(sanitizeChat('   ')).toBe('');
  });

  it('turns control characters into spaces', () => {
    expect(sanitizeChat('a\u0000b')).toBe('a b');
    expect(sanitizeChat('a\u0007b\u007fc\u0085d')).toBe('a b c d');
  });

  it('removes invisible characters instead of spacing words out, so they cannot hide a word from moderation', () => {
    expect(sanitizeChat('sh\u200bit')).toBe('shit');
    expect(sanitizeChat('f\u2060u\ufeffc\u00adk')).toBe('fuck');
    expect(sanitizeChat('\u202eevil\u202c')).toBe('evil');
    expect(sanitizeChat('\u3164\u200b')).toBe('');
  });

  it('keeps what real text needs: emoji sequences, Devanagari and accents', () => {
    expect(sanitizeChat('👨‍💻 🏳️‍🌈')).toBe('👨‍💻 🏳️‍🌈');
    expect(sanitizeChat('क्रिकेट बहुत अच्छा')).toBe('क्रिकेट बहुत अच्छा');
    expect(sanitizeChat('Cafe\u0301')).toBe('Café');
  });
});

describe('ChatService.post validation', () => {
  it('rejects non-strings, empty and oversized messages without spending rate-limit budget', async () => {
    const { chat, user, id, limiter } = await setup();
    for (const bad of [42, null, undefined, { text: 'x' }, ['x']]) {
      expect(await appError(chat.post(user, id, bad))).toMatchObject({ status: 400, code: 'invalid_text' });
    }
    for (const empty of ['', '   ', '\n\t', '\u200b\u3164']) {
      expect(await appError(chat.post(user, id, empty))).toMatchObject({ status: 400, code: 'empty_message' });
    }
    expect(await appError(chat.post(user, id, 'x'.repeat(MAX_CHAT_LENGTH + 1)))).toMatchObject({ status: 400, code: 'message_too_long' });
    // the limit counts the sanitised text: padding does not matter
    await expect(chat.post(user, id, ` ${'x'.repeat(MAX_CHAT_LENGTH)}   `)).resolves.toBeTruthy();
    expect(limiter.released).toHaveLength(0);
    // 25 invalid messages did not touch the budget: five valid ones still go through
    for (let i = 0; i < 20; i++) await appError(chat.post(user, id, ''));
    for (let i = 0; i < 4; i++) await chat.post(user, id, `ok ${i}`);
    expect(await stored(id)).toBe(5);
  });

  it('answers 404 for an unknown match', async () => {
    const { chat, user } = await setup();
    expect(await appError(chat.post(user, 'no-such-match', 'hello'))).toMatchObject({ status: 404, code: 'match_not_found' });
  });

  it('stores the sanitised text, the author name at that time, and broadcasts a chat event', async () => {
    const { chat, user, id, s } = await setup();
    const res = await chat.post(user, id, '  What   a\u200b shot \u0000 ! ');
    expect(res.message).toMatchObject({ matchId: id, userId: user.id, name: 'Fan One', text: 'What a shot !' });
    expect(res.message.id).toEqual(expect.any(Number));
    expect(Math.abs(res.message.ts - Date.now())).toBeLessThan(10_000);
    expect(res.moderation).toEqual({ checkedBy: 'rules', llmChecked: false });
    await sleep(5);
    const events = s.events.filter((e) => e.env.f.type === 'chat');
    expect(events).toHaveLength(1);
    expect(events[0]!.env.f).toEqual({ type: 'chat', matchId: id, message: res.message });
    expect(events[0]!.env.u).toBeUndefined();
  });
});

describe('ChatService rate limiting', () => {
  it('accepts exactly 5 of 10 concurrent messages from one fan and answers 429 to the rest', async () => {
    const { chat, user, id, s } = await setup();
    const results = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => chat.post(user, id, `message ${i}`)));
    const ok = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(ok).toHaveLength(5);
    expect(rejected).toHaveLength(5);
    for (const r of rejected) {
      expect(r.reason).toBeInstanceOf(AppError);
      expect(r.reason).toMatchObject({ status: 429, code: 'rate_limited' });
      expect(r.reason.extra.retryAfterMs).toBeGreaterThan(0);
      expect(r.reason.extra.retryAfterMs).toBeLessThanOrEqual(10_000);
      expect(r.reason.extra.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    }
    expect(await stored(id)).toBe(5);
    await sleep(5);
    expect(s.events.filter((e) => e.env.f.type === 'chat')).toHaveLength(5);

    // other fans are not affected by this fan's burst
    const other = await makeUser(db, 'Fan Two');
    await expect(chat.post(other, id, 'hello from another fan')).resolves.toBeTruthy();
  });

  it('hands the slot back when moderation blocks a message: only ACCEPTED messages count', async () => {
    const { chat, user, id, limiter } = await setup({ moderation: fakeModeration((t) => (t.startsWith('BAD') ? BLOCKED : ALLOWED)) });
    for (let i = 0; i < 5; i++) {
      const err = await appError(chat.post(user, id, `BAD ${i}`));
      expect(err).toMatchObject({ status: 422, code: 'blocked_by_moderation', extra: { category: 'harassment', source: 'rules' } });
    }
    expect(limiter.released).toHaveLength(5);
    for (let i = 0; i < 5; i++) await chat.post(user, id, `good ${i}`);
    expect(await appError(chat.post(user, id, 'good 5'))).toMatchObject({ status: 429, code: 'rate_limited' });
    expect(await stored(id)).toBe(5);
    // Recorded in the background on pooled connections, so neither the moment nor the insertion order is fixed.
    const readEvents = () => db.query<{ text: string; category: string; source: string; user_id: string }>('select text, category, source, user_id from moderation_events where match_id = $1 order by text', [id]);
    await vi.waitFor(async () => expect((await readEvents()).rows).toHaveLength(5), { timeout: 5000 });
    const events = await readEvents();
    expect(events.rows[0]).toEqual({ text: 'BAD 0', category: 'harassment', source: 'rules', user_id: user.id });
  });

  it('bounds even blocked attempts (cost guard: 4x the limit per window)', async () => {
    const { chat, user, id } = await setup({ moderation: fakeModeration(() => BLOCKED) });
    const codes: number[] = [];
    for (let i = 0; i < 25; i++) codes.push((await appError(chat.post(user, id, `abuse ${i}`))).status);
    expect(codes.slice(0, 20).every((c) => c === 422)).toBe(true);
    expect(codes.slice(20).every((c) => c === 429)).toBe(true);
  });

  it('gives the slot back when moderation itself fails or the insert fails', async () => {
    const boom = await setup({ moderation: fakeModeration(() => Promise.reject(new Error('moderation exploded'))) });
    for (let i = 0; i < 3; i++) await expect(boom.chat.post(boom.user, boom.id, `hello ${i}`)).rejects.toThrow('moderation exploded');
    expect(boom.limiter.released).toHaveLength(3);

    const { chat, id, limiter } = await setup();
    const ghost = { id: '00000000-0000-4000-8000-000000000001', name: 'Ghost', email: 'g@x', role: 'fan' as const, createdAt: new Date() }; // not in the users table
    await expect(chat.post(ghost, id, 'hi')).rejects.toThrow();
    expect(limiter.released).toHaveLength(1);
    // with the slot back, a full set of five real messages still fits afterwards
    const real = await makeUser(db);
    for (let i = 0; i < 5; i++) await chat.post(real, id, `m${i}`);
  });

  it('survives a failing bus: the message is stored and the sender gets a normal answer', async () => {
    const { s, user, id } = await setup();
    const matches = { exists: async () => true, publish: async () => Promise.reject(new Error('bus down')) } as unknown as MatchService;
    const limiter = new MemoryLimiter();
    limiters.push(limiter);
    const chat = new ChatService(s.cfg, db, matches, limiter, fakeModeration(() => ALLOWED), silentLog);
    await expect(chat.post(user, id, 'still delivered')).resolves.toMatchObject({ message: { text: 'still delivered' } });
    expect(await stored(id)).toBe(1);
  });
});

describe('ChatService with the real rule-based moderation', () => {
  it('blocks abuse (also when hidden with invisible characters) and records the event', async () => {
    const { chat, user, id } = await setup({ moderation: rulesOnly });
    expect(await appError(chat.post(user, id, 'you are a stupid idiot'))).toMatchObject({ status: 422, code: 'blocked_by_moderation', extra: { category: 'harassment', source: 'rules' } });
    expect(await appError(chat.post(user, id, 'what a sh\u200bit umpire'))).toMatchObject({ status: 422, code: 'blocked_by_moderation' });
    expect(await appError(chat.post(user, id, 'd\u3164ick'))).toMatchObject({ code: 'blocked_by_moderation' });
    await expect(chat.post(user, id, 'Great over by Rawat!')).resolves.toMatchObject({ moderation: { checkedBy: 'rules', llmChecked: false } });
    await sleep(20);
    const { rows } = await db.query<{ n: number }>('select count(*)::int as n from moderation_events where match_id = $1', [id]);
    expect(rows[0]!.n).toBe(3);
    expect(await stored(id)).toBe(1);
  });
});

describe('ChatService.recent / prune', () => {
  it('pages newest-first windows back in oldest-first order and clamps the limit', async () => {
    const { chat, user, id } = await setup({ chatLimit: 1000 });
    const ids: number[] = [];
    for (let i = 0; i < 12; i++) ids.push((await chat.post(user, id, `m${i}`)).message.id);
    expect((await chat.recent(id, 5)).map((m) => m.text)).toEqual(['m7', 'm8', 'm9', 'm10', 'm11']);
    expect((await chat.recent(id, 5, ids[7])).map((m) => m.text)).toEqual(['m2', 'm3', 'm4', 'm5', 'm6']);
    expect((await chat.recent(id, 5, ids[2])).map((m) => m.text)).toEqual(['m0', 'm1']);
    expect(await chat.recent(id, 5, ids[0])).toEqual([]);
    expect((await chat.recent(id, 0)).map((m) => m.text)).toEqual(['m11']);
    expect(await chat.recent(id, 5000)).toHaveLength(12);
    expect(await chat.recent('another-match', 10)).toEqual([]);
    expect((await chat.recent(id, 1))[0]).toMatchObject({ matchId: id, userId: user.id, name: 'Fan One', text: 'm11' });
  });

  it('prune() keeps only the newest messages of that match', async () => {
    const { chat, user, id } = await setup({ chatLimit: 1000 });
    const other = await setup({ chatLimit: 1000 });
    for (let i = 0; i < 12; i++) await chat.post(user, id, `m${i}`);
    await other.chat.post(other.user, other.id, 'untouched');
    await chat.prune(id, 500);
    expect(await stored(id)).toBe(12);
    await chat.prune(id, 5);
    expect((await chat.recent(id, 50)).map((m) => m.text)).toEqual(['m7', 'm8', 'm9', 'm10', 'm11']);
    await chat.prune(id, 5);
    expect(await stored(id)).toBe(5);
    await chat.prune(id, 0);
    expect(await stored(id)).toBe(0);
    await chat.prune('no-such-match', 5);
    expect(await stored(other.id)).toBe(1);
  });
});

describe('ChatService room limit', () => {
  const room = (limit: number) => ({ limits: { chatRoomLimit: limit, chatRoomWindowMs: 10_000 } });

  async function roomSetup(limit: number) {
    const s = await seedMatch(db, uniqueMatchId('r'), { cfg: room(limit) });
    const limiter = new SpyLimiter();
    limiters.push(limiter);
    const chat = new ChatService(s.cfg, db, s.matches, limiter, fakeModeration(() => ALLOWED), silentLog);
    return { s, chat, limiter, id: s.matchId };
  }

  it('answers 429 with Retry-After data once the room is full, and the fan keeps their own allowance', async () => {
    const { s, chat, id } = await roomSetup(3);
    const [a, b, late] = [await makeUser(db, 'A'), await makeUser(db, 'B'), await makeUser(db, 'Late')];
    await chat.post(a, id, 'one');
    await chat.post(a, id, 'two');
    await chat.post(b, id, 'three');
    const err = await appError(chat.post(late, id, 'too many'));
    expect(err).toMatchObject({ status: 429, code: 'chat_room_busy' });
    expect(err.extra).toMatchObject({ retryAfterSeconds: expect.any(Number) });
    expect(err.extra!.retryAfterSeconds as number).toBeGreaterThanOrEqual(1);
    expect(await stored(id)).toBe(3);
    expect(s.events.filter((e) => e.env.k === 'chat')).toHaveLength(3);
    // The rejected attempt did not use up any of Late's own 5 messages: lifting the room cap lets all five through.
    const open = new ChatService(testCfg(s.cfg, 1000), db, s.matches, (chat as any).limiter, fakeModeration(() => ALLOWED), silentLog);
    for (let i = 0; i < 5; i++) await open.post(late, id, `msg ${i}`);
    expect(await appError(open.post(late, id, 'sixth'))).toMatchObject({ status: 429, code: 'rate_limited' });
  });

  it('is per match, hands the room slot back when moderation blocks, and 0 turns it off', async () => {
    const { s, chat, id } = await roomSetup(1);
    const u = await makeUser(db, 'U');
    const other = await seedMatch(db, uniqueMatchId('r'), { cfg: room(1) });
    await chat.post(u, id, 'first');
    expect(await appError(chat.post(u, id, 'second'))).toMatchObject({ code: 'chat_room_busy' });
    await expect(chat.post(u, other.matchId, 'elsewhere')).resolves.toBeDefined();

    const blocker = new ChatService(s.cfg, db, s.matches, new MemoryLimiter(), fakeModeration((t) => (t === 'bad' ? BLOCKED : ALLOWED)), silentLog);
    limiters.push((blocker as any).limiter);
    await appError(blocker.post(u, id, 'bad'));
    await expect(blocker.post(u, id, 'good')).resolves.toBeDefined();

    const off = await roomSetup(0);
    for (let i = 0; i < 5; i++) await off.chat.post(u, off.id, `m${i}`);
  });
});

const testCfg = (cfg: Config, roomLimit: number): Config => ({ ...cfg, limits: { ...cfg.limits, chatRoomLimit: roomLimit } });
