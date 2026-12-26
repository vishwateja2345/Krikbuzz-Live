import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import webpush from 'web-push';
import type { PushSubscriptionInput } from '../../src/server/ai/contracts';
import { loadConfig, type Config } from '../../src/server/config';
import { createDb, type Db } from '../../src/server/db';
import { migrate } from '../../src/server/db/migrations';
import { createLogger } from '../../src/server/logger';
import type { DeliveredBall } from '../../src/server/services/matches';
import {
  MAX_SUBSCRIPTIONS_PER_MATCH,
  PushService,
  wicketPayload,
  type PushPayload,
  type PushSender,
  type PushServiceOptions,
} from '../../src/server/services/push';
import { newGame, nextDelivery, type ForcedEvent } from '../../src/server/sim/engine';
import { toBall, playGame } from '../../src/server/sim/simulate';
import { surname } from '../../src/shared/cricket';
import type { DismissalKind } from '../../src/shared/types';

const cfg = loadConfig({ NODE_ENV: 'test' }, { dotenv: false });
const ICON = '/icons/icon-192.png';
let db: Db;

// A broken fan-out leaves tests waiting on a sender that never runs: fail in seconds, not minutes.
vi.setConfig({ testTimeout: 15_000 });

// PGlite by default; point PUSH_TEST_DATABASE_URL at a THROWAWAY Postgres to run the same suite on the real thing.
beforeAll(async () => {
  const databaseUrl = process.env.PUSH_TEST_DATABASE_URL;
  db = await createDb({ databaseUrl, databaseSsl: false, dbPoolMax: databaseUrl ? 5 : 1, pgliteDir: undefined });
  await migrate(db);
});

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  await db.exec("delete from push_subscriptions; delete from app_settings where key = 'vapid_keys';");
});

// ---------------------------------------------------------------- fixtures

let seed = 0;
function makeSub(): PushSubscriptionInput {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    endpoint: `https://fcm.googleapis.com/fcm/send/sub${++seed}-${randomBytes(6).toString('hex')}`,
    keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') },
  };
}

const unsafe = (value: unknown): never => value as never;

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const gone = (status: number) => Object.assign(new Error(`push service answered ${status}`), { statusCode: status });

interface Call {
  sub: PushSubscriptionInput;
  payload: PushPayload;
  options: Parameters<PushSender>[2];
}

function recorder(behave: (sub: PushSubscriptionInput) => void | Promise<void> = () => undefined) {
  const calls: Call[] = [];
  const sender: PushSender = async (sub, payload, options) => {
    calls.push({ sub, payload: JSON.parse(payload) as PushPayload, options });
    await behave(sub);
  };
  return { calls, sender };
}

async function start(opts: PushServiceOptions = {}, config: Config = cfg): Promise<PushService> {
  const svc = new PushService({ cfg: config, db, log: createLogger('silent') }, opts);
  await svc.init();
  return svc;
}

async function join(svc: PushService, count: number, matchId = 'demo'): Promise<PushSubscriptionInput[]> {
  const subs = Array.from({ length: count }, () => makeSub());
  for (const subscription of subs) await svc.subscribe({ subscription, matchId, userId: null });
  return subs;
}

async function rows(): Promise<Array<{ endpoint: string; match_id: string; last_sent_at: Date | null }>> {
  const res = await db.query<{ endpoint: string; match_id: string; last_sent_at: Date | null }>(
    'select endpoint, match_id, last_sent_at from push_subscriptions order by id',
  );
  return res.rows;
}

const endpointsOf = (subs: PushSubscriptionInput[]): string[] => subs.map((s) => s.endpoint).sort();

/** Plays a whole game with the real simulator and keeps what MatchService hands to its listeners. */
function deliveries(matchId: string, game: number, forced: Record<number, ForcedEvent> = {}): DeliveredBall[] {
  const out: DeliveredBall[] = [];
  let state = newGame(matchId, game);
  while (state.status !== 'completed') {
    const step = nextDelivery(state, forced[out.length]);
    out.push({
      ball: toBall(matchId, out.length + 1, 1_700_000_000_000 + out.length * 2500, step.delivery),
      meta: step.meta,
      before: state,
      after: step.state,
      gameEnded: step.delivery.matchEnd,
      newGame: false,
    });
    state = step.state;
  }
  return out;
}

const demoGame = deliveries('demo', 1);
const wickets = demoGame.filter((d) => d.ball.wicket);
const quiet = demoGame.filter((d) => !d.ball.wicket);

// ---------------------------------------------------------------- init

describe('init', () => {
  it('generates the VAPID pair once and every instance reuses it', async () => {
    const a = new PushService({ cfg, db, log: createLogger('silent') });
    const b = new PushService({ cfg, db, log: createLogger('silent') });
    await Promise.all([a.init(), b.init()]);
    expect(a.enabled).toBe(true);
    expect(b.enabled).toBe(true);
    expect(a.publicKey()).toMatch(/^[A-Za-z0-9_-]{87}$/);
    expect(b.publicKey()).toBe(a.publicKey());

    const later = await start();
    expect(later.publicKey()).toBe(a.publicKey());

    const stored = await db.query<{ value: string }>("select value from app_settings where key = 'vapid_keys'");
    expect(stored.rows).toHaveLength(1);
    expect(JSON.parse(stored.rows[0]!.value)).toEqual({ publicKey: a.publicKey(), privateKey: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
  });

  it('prefers the keys from the environment and stores nothing', async () => {
    const keys = webpush.generateVAPIDKeys();
    const svc = await start({}, { ...cfg, vapid: { ...cfg.vapid, ...keys } });
    expect(svc.enabled).toBe(true);
    expect(svc.publicKey()).toBe(keys.publicKey);
    const stored = await db.query('select 1 from app_settings where key = $1', ['vapid_keys']);
    expect(stored.rows).toHaveLength(0);
  });

  it('configures web-push with the pair (real VAPID signing, no network)', async () => {
    const svc = await start();
    const details = webpush.generateRequestDetails(makeSub(), 'hello', { TTL: 60, urgency: 'high' });
    expect(details.headers.Authorization).toContain(`k=${svc.publicKey()}`);
    expect(details.headers.Urgency).toBe('high');
  });

  const good = webpush.generateVAPIDKeys();
  it.each<[string, Partial<Config['vapid']>]>([
    ['malformed keys', { publicKey: 'nope', privateKey: 'nope' }],
    ['a public key without its private key', { publicKey: good.publicKey, privateKey: undefined }],
    ['a private key without its public key', { publicKey: undefined, privateKey: good.privateKey }],
    ['an invalid subject', { publicKey: good.publicKey, privateKey: good.privateKey, subject: 'not a url' }],
  ])('stays disabled with a warning and never throws: %s', async (_name, vapid) => {
    const log = createLogger('silent');
    const warn = vi.spyOn(log, 'warn');
    const svc = new PushService({ cfg: { ...cfg, vapid: { ...cfg.vapid, ...vapid } }, db, log });
    await expect(svc.init()).resolves.toBeUndefined();
    expect(svc.enabled).toBe(false);
    expect(svc.publicKey()).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('stays disabled when the stored key setting is corrupt', async () => {
    await db.query("insert into app_settings (key, value) values ('vapid_keys', 'not json')");
    const svc = await start();
    expect(svc.enabled).toBe(false);
    expect(svc.publicKey()).toBeNull();
  });
});

// ---------------------------------------------------------------- subscribe / unsubscribe

describe('subscribe', () => {
  it('stores a subscription for the wicket event by default', async () => {
    const svc = await start();
    const s = makeSub();
    const userId = randomUUID();
    await svc.subscribe({ subscription: s, matchId: 'demo', userId });
    expect((await db.query('select * from push_subscriptions')).rows).toEqual([
      expect.objectContaining({
        endpoint: s.endpoint,
        p256dh: s.keys.p256dh,
        auth: s.keys.auth,
        match_id: 'demo',
        user_id: userId,
        events: 'wicket',
        last_sent_at: null,
      }),
    ]);
    expect(svc.stats()).toMatchObject({ subscriptions: 1 });
  });

  it('upserts by endpoint', async () => {
    const svc = await start();
    const first = makeSub();
    await svc.subscribe({ subscription: first, matchId: 'demo', userId: null });
    const refreshed = { endpoint: first.endpoint, keys: makeSub().keys };
    const userId = randomUUID();
    await svc.subscribe({ subscription: refreshed, matchId: 'other', userId, events: ['wicket', 'wicket'] });

    const all = await db.query<{ p256dh: string; auth: string; match_id: string; user_id: string; events: string }>('select * from push_subscriptions');
    expect(all.rows).toHaveLength(1);
    expect(all.rows[0]).toMatchObject({ p256dh: refreshed.keys.p256dh, auth: refreshed.keys.auth, match_id: 'other', user_id: userId, events: 'wicket' });
    expect(svc.stats()).toMatchObject({ subscriptions: 1 });
  });

  const overlong = `https://fcm.googleapis.com/${'a'.repeat(601 - 'https://fcm.googleapis.com/'.length)}`;
  const cases: Array<[string, (s: PushSubscriptionInput) => Record<string, unknown>, string]> = [
    ['a missing subscription', () => ({ subscription: undefined }), 'invalid_subscription'],
    ['missing keys', (s) => ({ subscription: { endpoint: s.endpoint } }), 'invalid_subscription'],
    ['an http endpoint', (s) => ({ subscription: { ...s, endpoint: s.endpoint.replace('https:', 'http:') } }), 'invalid_subscription'],
    ['an endpoint that is not a URL', (s) => ({ subscription: { ...s, endpoint: 'push me please' } }), 'invalid_subscription'],
    ['an endpoint over 600 characters', (s) => ({ subscription: { ...s, endpoint: overlong } }), 'invalid_subscription'],
    ['an IPv4 endpoint', (s) => ({ subscription: { ...s, endpoint: 'https://169.254.169.254/latest/meta-data' } }), 'invalid_subscription'],
    ['an IPv6 endpoint', (s) => ({ subscription: { ...s, endpoint: 'https://[::1]/push' } }), 'invalid_subscription'],
    ['a localhost endpoint', (s) => ({ subscription: { ...s, endpoint: 'https://localhost/push' } }), 'invalid_subscription'],
    ['an internal host name', (s) => ({ subscription: { ...s, endpoint: 'https://push.internal/send' } }), 'invalid_subscription'],
    ['a host without a dot', (s) => ({ subscription: { ...s, endpoint: 'https://metadata/send' } }), 'invalid_subscription'],
    ['an endpoint with credentials', (s) => ({ subscription: { ...s, endpoint: 'https://user:pw@fcm.googleapis.com/x' } }), 'invalid_subscription'],
    ['an endpoint with a custom port', (s) => ({ subscription: { ...s, endpoint: 'https://fcm.googleapis.com:8443/x' } }), 'invalid_subscription'],
    ['an endpoint with a backslash', (s) => ({ subscription: { ...s, endpoint: 'https://fcm.googleapis.com\\@127.0.0.1/x' } }), 'invalid_subscription'],
    ['an endpoint with whitespace', (s) => ({ subscription: { ...s, endpoint: 'https://fcm.googleapis.com/a b' } }), 'invalid_subscription'],
    ['a p256dh of the wrong size', (s) => ({ subscription: { ...s, keys: { ...s.keys, p256dh: s.keys.p256dh.slice(0, 80) } } }), 'invalid_subscription'],
    ['a padded p256dh', (s) => ({ subscription: { ...s, keys: { ...s.keys, p256dh: `${s.keys.p256dh}=` } } }), 'invalid_subscription'],
    ['a standard base64 p256dh', (s) => ({ subscription: { ...s, keys: { ...s.keys, p256dh: `${s.keys.p256dh.slice(0, 86)}+` } } }), 'invalid_subscription'],
    ['a non-string p256dh', (s) => ({ subscription: { ...s, keys: { ...s.keys, p256dh: 12345 } } }), 'invalid_subscription'],
    ['an auth secret that is too short', (s) => ({ subscription: { ...s, keys: { ...s.keys, auth: randomBytes(15).toString('base64url') } } }), 'invalid_subscription'],
    ['an auth secret that is too long', (s) => ({ subscription: { ...s, keys: { ...s.keys, auth: randomBytes(33).toString('base64url') } } }), 'invalid_subscription'],
    ['an auth secret that is not base64url', (s) => ({ subscription: { ...s, keys: { ...s.keys, auth: 'not base64url!!!!!!!!!!!' } } }), 'invalid_subscription'],
    ['an empty match id', () => ({ matchId: '' }), 'invalid_match'],
    ['a match id over 64 characters', () => ({ matchId: 'm'.repeat(65) }), 'invalid_match'],
    ['an unknown event', () => ({ events: ['six'] }), 'invalid_events'],
    ['wicket mixed with an unknown event', () => ({ events: ['wicket', 'six'] }), 'invalid_events'],
    ['an empty event list', () => ({ events: [] }), 'invalid_events'],
    ['events that are not a list', () => ({ events: 'wicket' }), 'invalid_events'],
    ['a user id that is not a UUID', () => ({ userId: 'user-1' }), 'invalid_user'],
  ];

  it.each(cases)('rejects %s with 400', async (_name, mutate, code) => {
    const svc = await start();
    const s = makeSub();
    await expect(svc.subscribe(unsafe({ subscription: s, matchId: 'demo', userId: null, ...mutate(s) }))).rejects.toMatchObject({ status: 400, code });
    expect(await rows()).toHaveLength(0);
  });

  it('accepts values at the limits', async () => {
    const svc = await start();
    const s = makeSub();
    const longest = `https://fcm.googleapis.com/${'a'.repeat(600 - 'https://fcm.googleapis.com/'.length)}`;
    expect(longest).toHaveLength(600);
    await svc.subscribe({ subscription: { endpoint: longest, keys: { p256dh: s.keys.p256dh, auth: randomBytes(32).toString('base64url') } }, matchId: 'm'.repeat(64), userId: null });
    expect(await rows()).toHaveLength(1);
  });

  it('accepts real push service hosts', async () => {
    const svc = await start();
    for (const host of ['updates.push.services.mozilla.com', 'web.push.apple.com', 'wns2-par02p.notify.windows.com', 'fcm.googleapis.com.']) {
      await svc.subscribe({ subscription: { ...makeSub(), endpoint: `https://${host}/wpush/v2/abc?token=x%2By` }, matchId: 'demo', userId: null });
    }
    expect(await rows()).toHaveLength(4);
  });

  it('caps subscriptions per match at 50,000', async () => {
    const svc = await start();
    await db.query(
      `insert into push_subscriptions (endpoint, p256dh, auth, match_id)
       select 'https://fcm.googleapis.com/fcm/send/bulk' || g, 'x', 'y', 'full' from generate_series(1, $1::int) g`,
      [MAX_SUBSCRIPTIONS_PER_MATCH],
    );
    const newcomer = makeSub();
    await expect(svc.subscribe({ subscription: newcomer, matchId: 'full', userId: null })).rejects.toMatchObject({ status: 409, code: 'subscription_limit' });

    // other matches are unaffected, but an endpoint cannot be moved into the full one
    await svc.subscribe({ subscription: newcomer, matchId: 'other', userId: null });
    await expect(svc.subscribe({ subscription: newcomer, matchId: 'full', userId: null })).rejects.toMatchObject({ code: 'subscription_limit' });

    // a member of the full match can still refresh its keys
    const member = makeSub();
    await db.query("update push_subscriptions set endpoint = $1 where endpoint = 'https://fcm.googleapis.com/fcm/send/bulk1'", [member.endpoint]);
    await svc.subscribe({ subscription: member, matchId: 'full', userId: null });
    const members = await db.query<{ n: number }>("select count(*)::int as n from push_subscriptions where match_id = 'full'");
    expect(members.rows[0]!.n).toBe(MAX_SUBSCRIPTIONS_PER_MATCH);

    // and room frees up when somebody leaves
    await svc.unsubscribe(member.endpoint);
    await svc.subscribe({ subscription: newcomer, matchId: 'full', userId: null });
    expect((await rows()).filter((r) => r.endpoint === newcomer.endpoint)).toEqual([expect.objectContaining({ match_id: 'full' })]);
  });

  it('still stores subscriptions while push is disabled', async () => {
    const svc = await start({}, { ...cfg, vapid: { ...cfg.vapid, publicKey: 'bad', privateKey: 'bad' } });
    expect(svc.enabled).toBe(false);
    await join(svc, 1);
    expect(await rows()).toHaveLength(1);
  });
});

describe('unsubscribe', () => {
  it('deletes the subscription and is harmless for unknown endpoints', async () => {
    const svc = await start();
    const [a, b] = await join(svc, 2);
    await svc.unsubscribe(a!.endpoint);
    await svc.unsubscribe('https://fcm.googleapis.com/fcm/send/never-subscribed');
    expect((await rows()).map((r) => r.endpoint)).toEqual([b!.endpoint]);
    expect(svc.stats()).toMatchObject({ subscriptions: 1 });
  });

  it('requires an endpoint', async () => {
    const svc = await start();
    await expect(svc.unsubscribe('')).rejects.toMatchObject({ status: 400 });
    await expect(svc.unsubscribe(unsafe(undefined))).rejects.toMatchObject({ status: 400 });
  });
});

describe('stats', () => {
  it('starts from the stored subscriptions and reports the counters', async () => {
    await db.query(
      `insert into push_subscriptions (endpoint, p256dh, auth, match_id)
       select 'https://fcm.googleapis.com/fcm/send/seed' || g, 'x', 'y', 'demo' from generate_series(1, 7) g`,
    );
    const svc = await start();
    expect(svc.stats()).toEqual({ enabled: true, subscriptions: 7, sent: 0, failed: 0, removed: 0, lastError: null, lastFanoutMs: null });
  });

  it('picks up subscriptions stored by other instances once the cached count is old', async () => {
    const svc = await start();
    expect(svc.stats()).toMatchObject({ subscriptions: 0 });
    await db.query(
      `insert into push_subscriptions (endpoint, p256dh, auth, match_id)
       select 'https://fcm.googleapis.com/fcm/send/peer' || g, 'x', 'y', 'demo' from generate_series(1, 5) g`,
    );
    expect(svc.stats()).toMatchObject({ subscriptions: 0 }); // still cached

    const later = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11_000);
    svc.stats(); // the refresh runs in the background
    later.mockRestore();
    await vi.waitFor(() => expect(svc.stats()).toMatchObject({ subscriptions: 5 }));
  });
});

// ---------------------------------------------------------------- sendTest

describe('sendTest', () => {
  it('returns false for an unknown endpoint and sends nothing', async () => {
    const { calls, sender } = recorder();
    const svc = await start({ sender });
    expect(await svc.sendTest('https://fcm.googleapis.com/fcm/send/unknown')).toBe(false);
    expect(await svc.sendTest(unsafe(undefined))).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('sends a test notification to a stored subscription and returns true', async () => {
    const { calls, sender } = recorder();
    const svc = await start({ sender });
    const [s] = await join(svc, 1, 'match-7');
    expect(await svc.sendTest(s!.endpoint)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.sub).toEqual(s);
    expect(calls[0]!.options).toEqual({ TTL: 60, urgency: 'high' });
    expect(calls[0]!.payload).toEqual({
      title: 'Krikbuzz Live',
      body: expect.any(String),
      tag: 'test',
      url: '/?match=match-7',
      icon: ICON,
      badge: ICON,
      matchId: 'match-7',
      seq: 0,
    });
    expect((await rows())[0]!.last_sent_at).toBeNull();
    expect(svc.stats()).toMatchObject({ sent: 1 });
  });

  it.each([404, 410])('deletes the subscription and returns false on HTTP %i', async (status) => {
    const { sender } = recorder(() => {
      throw gone(status);
    });
    const svc = await start({ sender });
    const [s] = await join(svc, 1);
    expect(await svc.sendTest(s!.endpoint)).toBe(false);
    expect(await rows()).toHaveLength(0);
    expect(svc.stats()).toMatchObject({ removed: 1, subscriptions: 0, failed: 0 });
  });

  it('keeps the subscription and returns false on other failures', async () => {
    const { sender } = recorder(() => {
      throw gone(503);
    });
    const svc = await start({ sender });
    const [s] = await join(svc, 1);
    expect(await svc.sendTest(s!.endpoint)).toBe(false);
    expect(await rows()).toHaveLength(1);
    expect(svc.stats()).toMatchObject({ failed: 1, removed: 0, lastError: 'HTTP 503: push service answered 503' });
  });

  it('returns false while push is disabled', async () => {
    const { calls, sender } = recorder();
    const svc = await start({ sender }, { ...cfg, vapid: { ...cfg.vapid, publicKey: 'bad', privateKey: 'bad' } });
    const [s] = await join(svc, 1);
    expect(await svc.sendTest(s!.endpoint)).toBe(false);
    expect(calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------- wicket fan-out

describe('onBall', () => {
  it('works on the simulator\'s own deliveries', () => {
    expect(demoGame.map((d) => d.ball)).toEqual(playGame('demo', 1).balls);
    expect(wickets.length).toBeGreaterThanOrEqual(4);
    expect(quiet.length).toBeGreaterThan(100);
  });

  it('ignores deliveries that are not wickets', async () => {
    const { calls, sender } = recorder();
    const svc = await start({ sender });
    await join(svc, 2);
    for (const d of quiet.slice(0, 60)) svc.onBall(d);
    await svc.whenIdle();
    expect(calls).toHaveLength(0);
    expect(svc.stats()).toMatchObject({ sent: 0, lastFanoutMs: null });
  });

  it('does nothing while push is disabled', async () => {
    const { calls, sender } = recorder();
    const svc = await start({ sender }, { ...cfg, vapid: { ...cfg.vapid, publicKey: 'bad', privateKey: 'bad' } });
    await join(svc, 2);
    svc.onBall(wickets[0]!);
    await svc.whenIdle();
    expect(calls).toHaveLength(0);
  });

  it('notifies the due subscribers of that match without blocking the caller', async () => {
    const gate = deferred();
    const { calls, sender } = recorder(() => gate.promise);
    const svc = await start({ sender });
    const demo = await join(svc, 3);
    const [other] = await join(svc, 1, 'other');
    await db.query("insert into push_subscriptions (endpoint, p256dh, auth, match_id, events) values ('https://fcm.googleapis.com/fcm/send/six-only', 'x', 'y', 'demo', 'six')");
    const w = wickets[0]!;

    const immediate = vi.spyOn(globalThis, 'setImmediate');
    expect(svc.onBall(w)).toBeUndefined();
    expect(immediate).toHaveBeenCalledTimes(1); // the fan-out is scheduled, not run, inside onBall
    immediate.mockRestore();
    expect(calls).toHaveLength(0);
    await vi.waitFor(() => expect(calls.length).toBeGreaterThan(0));
    expect(svc.stats()).toMatchObject({ sent: 0 }); // still stuck in the sender, yet the caller is long gone
    gate.resolve();
    await svc.whenIdle();

    expect(endpointsOf(calls.map((c) => c.sub))).toEqual(endpointsOf(demo));
    for (const c of calls) {
      expect(c.options).toEqual({ TTL: 60, urgency: 'high' });
      expect(c.payload).toEqual({
        title: expect.stringMatching(/^WICKET! /),
        body: expect.any(String),
        tag: `wicket-${w.ball.seq}`,
        url: '/?match=demo',
        icon: ICON,
        badge: ICON,
        matchId: 'demo',
        seq: w.ball.seq,
      });
    }
    const stamped = await rows();
    expect(stamped.filter((r) => r.last_sent_at !== null).map((r) => r.endpoint).sort()).toEqual(endpointsOf(demo));
    expect(stamped.find((r) => r.endpoint === other!.endpoint)!.last_sent_at).toBeNull();
    expect(svc.stats()).toMatchObject({ enabled: true, sent: 3, failed: 0, removed: 0, lastError: null, lastFanoutMs: expect.any(Number) });
  });

  it('notifies each subscriber at most once every 20 seconds', async () => {
    const { calls, sender } = recorder();
    const svc = await start({ sender });
    const early = await join(svc, 2);
    const [w1, w2, w3, w4] = wickets;

    svc.onBall(w1!);
    await svc.whenIdle();
    expect(calls).toHaveLength(2);

    svc.onBall(w2!); // a collapse: nothing new inside the window
    await svc.whenIdle();
    expect(calls).toHaveLength(2);

    await db.query("update push_subscriptions set last_sent_at = now() - interval '19 seconds'");
    svc.onBall(w3!);
    await svc.whenIdle();
    expect(calls).toHaveLength(2);

    await db.query("update push_subscriptions set last_sent_at = now() - interval '21 seconds'");
    const [fresh] = await join(svc, 1); // never notified yet, so it is due as well
    svc.onBall(w4!);
    await svc.whenIdle();
    const last = calls.slice(2);
    expect(endpointsOf(last.map((c) => c.sub))).toEqual(endpointsOf([...early, fresh!]));
    expect(new Set(last.map((c) => c.payload.tag))).toEqual(new Set([`wicket-${w4!.ball.seq}`]));
  });

  it.each([404, 410])('removes subscriptions the push service reports gone (HTTP %i)', async (status) => {
    const dead = makeSub();
    const { calls, sender } = recorder((sub) => {
      if (sub.endpoint === dead.endpoint) throw gone(status);
    });
    const svc = await start({ sender });
    const live = await join(svc, 2);
    await svc.subscribe({ subscription: dead, matchId: 'demo', userId: null });

    svc.onBall(wickets[0]!);
    await svc.whenIdle();

    expect(calls).toHaveLength(3);
    expect((await rows()).map((r) => r.endpoint).sort()).toEqual(endpointsOf(live));
    expect(svc.stats()).toMatchObject({ sent: 2, removed: 1, failed: 0, subscriptions: 2 });
  });

  it('counts other failures, keeps the subscription and tries it again on the next wicket', async () => {
    const flaky = makeSub();
    let healthy = false;
    const { calls, sender } = recorder((sub) => {
      if (sub.endpoint === flaky.endpoint && !healthy) throw gone(503);
    });
    const svc = await start({ sender });
    await join(svc, 2);
    await svc.subscribe({ subscription: flaky, matchId: 'demo', userId: null });

    svc.onBall(wickets[0]!);
    await svc.whenIdle();
    expect(svc.stats()).toMatchObject({ sent: 2, failed: 1, removed: 0, lastError: 'HTTP 503: push service answered 503' });
    const afterFirst = await rows();
    expect(afterFirst).toHaveLength(3);
    expect(afterFirst.find((r) => r.endpoint === flaky.endpoint)!.last_sent_at).toBeNull();

    healthy = true;
    svc.onBall(wickets[1]!);
    await svc.whenIdle();
    const retried = calls.slice(3);
    expect(retried.map((c) => c.sub.endpoint)).toEqual([flaky.endpoint]);
    expect(retried[0]!.payload.tag).toBe(`wicket-${wickets[1]!.ball.seq}`);
    expect(svc.stats()).toMatchObject({ sent: 3, failed: 1 });
  });

  it('survives a sender that throws synchronously', async () => {
    const bad = makeSub();
    const delivered: string[] = [];
    const sender: PushSender = (sub) => {
      if (sub.endpoint === bad.endpoint) throw new Error('boom');
      delivered.push(sub.endpoint);
      return Promise.resolve();
    };
    const svc = await start({ sender });
    await svc.subscribe({ subscription: bad, matchId: 'demo', userId: null });
    const others = await join(svc, 2);

    expect(() => svc.onBall(wickets[0]!)).not.toThrow();
    await svc.whenIdle();

    expect(delivered.sort()).toEqual(endpointsOf(others));
    expect(svc.stats()).toMatchObject({ sent: 2, failed: 1, lastError: 'boom' });
    const next = await svc.sendTest(others[0]!.endpoint);
    expect(next).toBe(true);
  });

  it('collapses a burst into the running fan-out plus at most one pending', async () => {
    const gate = deferred();
    let blocked = false;
    const { calls, sender } = recorder(async () => {
      if (blocked) return;
      blocked = true;
      await gate.promise;
    });
    const svc = await start({ sender });
    const [early] = await join(svc, 1);
    const [w1, w2, w3, w4] = wickets;

    svc.onBall(w1!);
    await vi.waitFor(() => expect(blocked).toBe(true)); // fan-out 1 is inside the sender
    const [late] = await join(svc, 1);
    svc.onBall(w2!);
    svc.onBall(w3!); // replaces w2 as the single pending fan-out
    gate.resolve();
    await svc.whenIdle();

    expect(calls.map((c) => [c.sub.endpoint, c.payload.tag])).toEqual([
      [early!.endpoint, `wicket-${w1!.ball.seq}`],
      [late!.endpoint, `wicket-${w3!.ball.seq}`],
    ]);

    // the bookkeeping is cleaned up: the next wicket starts a fresh fan-out
    await db.query("update push_subscriptions set last_sent_at = now() - interval '21 seconds'");
    svc.onBall(w4!);
    await svc.whenIdle();
    expect(calls).toHaveLength(4);
    expect(calls[3]!.payload.tag).toBe(`wicket-${w4!.ball.seq}`);
  });

  it('runs fan-outs of different matches side by side', async () => {
    const { calls, sender } = recorder();
    const svc = await start({ sender });
    const demo = await join(svc, 2, 'demo');
    const other = await join(svc, 2, 'other');
    const otherWicket = deliveries('other', 1).find((d) => d.ball.wicket)!;

    svc.onBall(wickets[0]!);
    svc.onBall(otherWicket);
    await svc.whenIdle();

    const by = (matchId: string) => calls.filter((c) => c.payload.matchId === matchId).map((c) => c.sub);
    expect(endpointsOf(by('demo'))).toEqual(endpointsOf(demo));
    expect(endpointsOf(by('other'))).toEqual(endpointsOf(other));
  });

  async function peakParallelism(subscribers: number, opts: PushServiceOptions): Promise<number> {
    await db.exec('delete from push_subscriptions');
    let active = 0;
    let peak = 0;
    const sender: PushSender = async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
    };
    const svc = await start({ ...opts, sender });
    await join(svc, subscribers);
    svc.onBall(wickets[0]!);
    await svc.whenIdle();
    expect(svc.stats()).toMatchObject({ sent: subscribers });
    return peak;
  }

  it('limits parallel sends to the configured pool size', async () => {
    expect(await peakParallelism(10, { concurrency: 3 })).toBe(3);
  });

  it('uses a pool of 25 by default', async () => {
    expect(await peakParallelism(60, {})).toBe(25);
  });

  it('falls back to the defaults for unusable pool options instead of sending nothing', async () => {
    expect(await peakParallelism(30, { concurrency: Number.NaN, pageSize: 0 })).toBe(25);
  });

  it.each([4, 5])('walks %i subscribers page by page without skipping or repeating anyone', async (count) => {
    const { calls, sender } = recorder();
    const svc = await start({ sender, pageSize: 2 });
    const subs = await join(svc, count);
    svc.onBall(wickets[0]!);
    await svc.whenIdle();
    expect(calls.map((c) => c.sub.endpoint).sort()).toEqual(endpointsOf(subs));
    expect((await rows()).every((r) => r.last_sent_at !== null)).toBe(true);
  });

  it('visits every page once even when every send fails', async () => {
    const { calls, sender } = recorder(() => {
      throw gone(503);
    });
    const svc = await start({ sender, pageSize: 2 });
    const subs = await join(svc, 5);
    svc.onBall(wickets[0]!);
    await svc.whenIdle();
    expect(calls.map((c) => c.sub.endpoint).sort()).toEqual(endpointsOf(subs));
    expect(svc.stats()).toMatchObject({ sent: 0, failed: 5 });
  }, 5000);

  it('finishes without sending when nobody is subscribed', async () => {
    const { calls, sender } = recorder();
    const svc = await start({ sender });
    await join(svc, 2, 'other');
    svc.onBall(wickets[0]!);
    await svc.whenIdle();
    expect(calls).toHaveLength(0);
    expect(svc.stats()).toMatchObject({ sent: 0, lastFanoutMs: expect.any(Number) });
  });

  it('survives database errors during a fan-out and recovers on the next wicket', async () => {
    let down = false;
    const flaky: Db = {
      ...db,
      query: async (text, params) => {
        if (down) throw new Error('db down');
        return db.query(text, params);
      },
    };
    const { calls, sender } = recorder();
    const svc = new PushService({ cfg, db: flaky, log: createLogger('silent') }, { sender });
    await svc.init();
    await join(svc, 2);

    down = true;
    expect(() => svc.onBall(wickets[0]!)).not.toThrow();
    await svc.whenIdle();
    expect(calls).toHaveLength(0);
    expect(svc.stats()).toMatchObject({ lastError: 'db down' });

    down = false;
    svc.onBall(wickets[1]!);
    await svc.whenIdle();
    expect(calls).toHaveLength(2);
  });
});

// ---------------------------------------------------------------- payload text

describe('wicketPayload', () => {
  const HOW: Record<DismissalKind, (fielder: string, bowler: string) => string> = {
    bowled: (_f, b) => `b ${b}`,
    caught: (f, b) => `c ${f} b ${b}`,
    caught_bowled: (_f, b) => `c & b ${b}`,
    lbw: (_f, b) => `lbw b ${b}`,
    stumped: (f, b) => `st ${f} b ${b}`,
    runout: (f) => `run out (${f})`,
    hitwicket: (_f, b) => `hit wicket b ${b}`,
  };

  function onePerKind(): Map<DismissalKind, DeliveredBall> {
    const found = new Map<DismissalKind, DeliveredBall>();
    for (let game = 1; game <= 500 && found.size < 7; game++) {
      for (const d of deliveries('kinds', game)) {
        const kind = d.ball.dismissal?.kind;
        if (kind && !found.has(kind)) found.set(kind, d);
      }
    }
    return found;
  }

  const perKind = onePerKind();

  it('finds a real delivery for every dismissal kind', () => {
    expect([...perKind.keys()].sort()).toEqual(Object.keys(HOW).sort());
  });

  it.each(Object.keys(HOW) as DismissalKind[])('formats a %s wicket from the ball facts', (kind) => {
    const d = perKind.get(kind)!;
    const out = d.ball.dismissal!;
    const batter = surname(out.playerOut);
    const bowler = surname(d.ball.bowler);
    const fielder = out.fielder ? surname(out.fielder) : '?';
    const s = d.ball.score;

    expect(wicketPayload(d)).toEqual({
      title: kind === 'runout' ? `WICKET! ${batter} run out` : `WICKET! ${bowler} gets ${batter}`,
      body: `${batter} ${HOW[kind](fielder, bowler)} for ${d.meta.outRuns} (${d.meta.outBalls}). ${d.ball.battingTeam} ${s.runs}/${s.wickets} after ${s.overs} overs.`,
      tag: `wicket-${d.ball.seq}`,
      url: `/?match=${d.ball.matchId}`,
      icon: ICON,
      badge: ICON,
      matchId: d.ball.matchId,
      seq: d.ball.seq,
    });
  });

  const caught = (): DeliveredBall => {
    const base = perKind.get('caught')!;
    return {
      ...base,
      ball: {
        ...base.ball,
        seq: 41,
        matchId: 'demo',
        bowler: 'Rajat Pawar',
        battingTeam: 'MUM',
        score: { runs: 54, wickets: 3, legalBalls: 38, overs: '6.2', runRate: 8.53 },
        dismissal: { kind: 'caught', playerOut: 'Aarav Malhotra', fielder: 'Mayank Rawat', bowlerCredited: true },
      },
      meta: { ...base.meta, outRuns: 34, outBalls: 21 },
    };
  };

  it('reads like the example: names are surnames, the tally comes from the step meta', () => {
    expect(wicketPayload(caught())).toMatchObject({
      title: 'WICKET! Pawar gets Malhotra',
      body: 'Malhotra c Rawat b Pawar for 34 (21). MUM 54/3 after 6.2 overs.',
      tag: 'wicket-41',
      url: '/?match=demo',
    });
  });

  it('leaves the tally out when the step meta does not carry one', () => {
    const d = caught();
    expect(wicketPayload({ ...d, meta: { batterRuns: 0, batterBalls: 0, milestone: null } }).body).toBe(
      'Malhotra c Rawat b Pawar. MUM 54/3 after 6.2 overs.',
    );
  });

  it('degrades to the score when the ball carries no dismissal', () => {
    const d = caught();
    expect(wicketPayload({ ...d, ball: { ...d.ball, dismissal: null } })).toMatchObject({
      title: 'WICKET!',
      body: 'MUM 54/3 after 6.2 overs.',
    });
  });

  it('encodes odd match ids in the url', () => {
    const d = caught();
    expect(wicketPayload({ ...d, ball: { ...d.ball, matchId: 'a b&c' } }).url).toBe('/?match=a%20b%26c');
  });
});

// ---------------------------------------------------------------- default transport

describe('default transport', () => {
  it('sends through web-push with TTL, urgency, a socket timeout and the VAPID details', async () => {
    const send = vi.spyOn(webpush, 'sendNotification').mockResolvedValue({ statusCode: 201, body: '', headers: {} });
    try {
      const svc = await start();
      const [s] = await join(svc, 1);
      expect(await svc.sendTest(s!.endpoint)).toBe(true);

      expect(send).toHaveBeenCalledTimes(1);
      const [sub, payload, options] = send.mock.calls[0]!;
      expect(sub).toEqual(s);
      expect(JSON.parse(payload as string)).toMatchObject({ tag: 'test', matchId: 'demo' });
      expect(options).toEqual({
        TTL: 60,
        urgency: 'high',
        timeout: 10_000,
        vapidDetails: { subject: cfg.vapid.subject, publicKey: svc.publicKey(), privateKey: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) },
      });
    } finally {
      send.mockRestore();
    }
  });

  it('removes a subscription when web-push reports 410', async () => {
    const send = vi.spyOn(webpush, 'sendNotification').mockRejectedValue(new webpush.WebPushError('Received unexpected response code', 410, {}, 'gone', 'https://fcm.googleapis.com/x'));
    try {
      const svc = await start();
      const [s] = await join(svc, 1);
      expect(await svc.sendTest(s!.endpoint)).toBe(false);
      expect(await rows()).toHaveLength(0);
    } finally {
      send.mockRestore();
    }
  });
});
