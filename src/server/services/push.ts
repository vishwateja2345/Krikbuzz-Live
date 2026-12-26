import { isIP } from 'node:net';
import webpush from 'web-push';
import { dismissalText, surname } from '../../shared/cricket';
import type { PushDeps, PushEngine, PushSubscriptionInput } from '../ai/contracts';
import type { Config } from '../config';
import type { Db } from '../db';
import { badRequest, conflict } from '../errors';
import type { Logger } from '../logger';
import type { DeliveredBall } from './matches';
import { getOrCreateSetting } from './settings';

export interface PushSendOptions {
  TTL: number;
  urgency: 'high' | 'normal' | 'low';
}

export type PushSender = (sub: PushSubscriptionInput, payload: string, options: PushSendOptions) => Promise<void>;

/** The JSON the service worker receives. */
export interface PushPayload {
  title: string;
  body: string;
  tag: string;
  url: string;
  icon: string;
  badge: string;
  matchId: string;
  seq: number;
}

export interface PushServiceOptions {
  /** Replaces web-push's sendNotification (tests, or another transport). */
  sender?: PushSender;
  /** Parallel sends during one fan-out. */
  concurrency?: number;
  /** Subscriptions loaded per database page during a fan-out. */
  pageSize?: number;
}

export const MAX_SUBSCRIPTIONS_PER_MATCH = 50_000;

const SETTING_KEY = 'vapid_keys';
const MAX_ENDPOINT_LENGTH = 600;
const MAX_MATCH_ID_LENGTH = 64;
const SUPPORTED_EVENTS: readonly string[] = ['wicket'];
const THROTTLE_SECONDS = 20;
const DEFAULT_CONCURRENCY = 25;
const DEFAULT_PAGE_SIZE = 1000;
const SEND_TIMEOUT_MS = 10_000;
const COUNT_TTL_MS = 10_000;
const ICON = '/icons/icon-192.png';
const SEND_OPTIONS: PushSendOptions = { TTL: 60, urgency: 'high' };

const BASE64URL = /^[A-Za-z0-9_-]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// WHATWG and legacy URL parsers disagree on these, so they never reach web-push.
const UNSAFE_URL_CHARS = /[\s\u0000-\u001f\u007f\\]/;
const INTERNAL_HOST = /(^|\.)(localhost|local|internal|lan|home|corp|intranet|localdomain|arpa)\.?$/;

// One statement keeps the per-match cap and the upsert together; an endpoint already on this match may always refresh.
const UPSERT_SQL = `
insert into push_subscriptions (endpoint, p256dh, auth, match_id, user_id, events)
select $1::text, $2::text, $3::text, $4::text, $5::uuid, $6::text
 where (select count(*) from push_subscriptions where match_id = $4::text) < $7::int
    or exists (select 1 from push_subscriptions where endpoint = $1::text and match_id = $4::text)
on conflict (endpoint) do update
   set p256dh = excluded.p256dh, auth = excluded.auth, match_id = excluded.match_id, user_id = excluded.user_id, events = excluded.events
returning (xmax = 0) as inserted`;

const DUE_SQL = `
select id, endpoint, p256dh, auth from push_subscriptions
 where match_id = $1::text and id > $2::int and 'wicket' = any(string_to_array(events, ','))
   and (last_sent_at is null or last_sent_at < now() - ($3::int * interval '1 second'))
 order by id limit $4::int`;

interface Keys {
  publicKey: string;
  privateKey: string;
}

interface SubRow {
  id: number;
  endpoint: string;
  p256dh: string;
  auth: string;
}

interface FanoutState {
  /** Latest wicket that fell while this match's fan-out was running; at most one is kept. */
  pending: DeliveredBall | null;
  done: Promise<void>;
}

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null;
const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const matchUrl = (matchId: string): string => `/?match=${encodeURIComponent(matchId)}`;
const invalidSubscription = (message: string) => badRequest(message, 'invalid_subscription');
const wholeNumber = (n: number | undefined, fallback: number): number => (n !== undefined && Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback);

function httpStatus(err: unknown): number | undefined {
  const code = isRecord(err) ? err.statusCode : undefined;
  return typeof code === 'number' ? code : undefined;
}

function describeError(err: unknown): string {
  const status = httpStatus(err);
  return `${status ? `HTTP ${status}: ` : ''}${errorMessage(err)}`.slice(0, 200);
}

async function runPool<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) await work(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** Push services are public https hosts; refusing anything else keeps the server from being aimed at internal addresses. */
function checkEndpoint(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_ENDPOINT_LENGTH || UNSAFE_URL_CHARS.test(raw)) {
    throw invalidSubscription(`endpoint must be a URL of at most ${MAX_ENDPOINT_LENGTH} characters`);
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw invalidSubscription('endpoint is not a valid URL');
  }
  const host = url.hostname;
  const service = host.replace(/\.$/, '');
  const publicHost = (['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com'].includes(service)
    || service.endsWith('.notify.windows.com') || service.endsWith('.push.apple.com')) && isIP(host) === 0 && !INTERNAL_HOST.test(host);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !publicHost) {
    throw invalidSubscription('endpoint must be an https URL on a public host');
  }
  return raw;
}

function checkKey(raw: unknown, name: string, minBytes: number, maxBytes: number): string {
  if (typeof raw === 'string' && raw.length <= 128 && BASE64URL.test(raw)) {
    const bytes = Buffer.from(raw, 'base64url').length;
    if (bytes >= minBytes && bytes <= maxBytes) return raw;
  }
  throw invalidSubscription(`keys.${name} is not a valid base64url key`);
}

function checkMatchId(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_MATCH_ID_LENGTH) {
    throw badRequest(`matchId must be 1-${MAX_MATCH_ID_LENGTH} characters`, 'invalid_match');
  }
  return raw;
}

function checkEvents(raw: unknown): string {
  if (raw === undefined) return 'wicket';
  if (!Array.isArray(raw) || raw.length === 0 || !raw.every((e) => typeof e === 'string' && SUPPORTED_EVENTS.includes(e))) {
    throw badRequest(`events must be a non-empty list drawn from: ${SUPPORTED_EVENTS.join(', ')}`, 'invalid_events');
  }
  return [...new Set(raw as string[])].sort().join(',');
}

/** Notification for one wicket; every number comes from the delivered ball (the dismissed batter's tally from the step meta). */
export function wicketPayload(d: DeliveredBall): PushPayload {
  const b = d.ball;
  const out = b.dismissal;
  const score = `${b.battingTeam} ${b.score.runs}/${b.score.wickets} after ${b.score.overs} overs.`;
  let title = 'WICKET!';
  let body = score;
  if (out) {
    const batter = surname(out.playerOut);
    const { outRuns, outBalls } = d.meta;
    const tally = outRuns !== undefined && outBalls !== undefined ? ` for ${outRuns} (${outBalls})` : '';
    title = out.kind === 'runout' ? `WICKET! ${batter} run out` : `WICKET! ${surname(b.bowler)} gets ${batter}`;
    body = `${batter} ${dismissalText(out, b.bowler)}${tally}. ${score}`;
  }
  return { title, body, tag: `wicket-${b.seq}`, url: matchUrl(b.matchId), icon: ICON, badge: ICON, matchId: b.matchId, seq: b.seq };
}

function testPayload(matchId: string): PushPayload {
  return {
    title: 'Krikbuzz Live',
    body: 'Test notification: wicket alerts are on for this match.',
    tag: 'test',
    url: matchUrl(matchId),
    icon: ICON,
    badge: ICON,
    matchId,
    seq: 0,
  };
}

export class PushService implements PushEngine {
  private readonly cfg: Config;
  private readonly db: Db;
  private readonly log: Logger;
  private readonly sender: PushSender;
  private readonly concurrency: number;
  private readonly pageSize: number;
  private readonly running = new Map<string, FanoutState>();
  private keys: Keys | null = null;
  private ready = false;
  private sent = 0;
  private failed = 0;
  private removed = 0;
  private lastError: string | null = null;
  private lastFanoutMs: number | null = null;
  private subscriptions = 0;
  private countedAt = 0;
  private counting = false;

  constructor(deps: PushDeps, opts: PushServiceOptions = {}) {
    this.cfg = deps.cfg;
    this.db = deps.db;
    this.log = deps.log;
    this.sender = opts.sender ?? ((sub, payload, options) => this.sendWithWebPush(sub, payload, options));
    this.concurrency = wholeNumber(opts.concurrency, DEFAULT_CONCURRENCY);
    this.pageSize = wholeNumber(opts.pageSize, DEFAULT_PAGE_SIZE);
  }

  get enabled(): boolean {
    return this.ready;
  }

  publicKey(): string | null {
    return this.keys?.publicKey ?? null;
  }

  async init(): Promise<void> {
    this.ready = false;
    this.keys = null;
    try {
      const { keys, source } = await this.loadKeys();
      webpush.setVapidDetails(this.cfg.vapid.subject, keys.publicKey, keys.privateKey);
      this.keys = keys;
      this.ready = true;
      this.log.info({ source }, 'web push enabled');
    } catch (err) {
      this.log.warn({ err: errorMessage(err) }, 'web push disabled: no valid VAPID key pair');
      return;
    }
    await this.recount();
  }

  async subscribe(input: { subscription: PushSubscriptionInput; matchId: string; userId: string | null; events?: string[] }): Promise<void> {
    const sub: unknown = input.subscription;
    if (!isRecord(sub) || !isRecord(sub.keys)) throw invalidSubscription('subscription must contain an endpoint and keys');
    const endpoint = checkEndpoint(sub.endpoint);
    const p256dh = checkKey(sub.keys.p256dh, 'p256dh', 65, 65);
    const auth = checkKey(sub.keys.auth, 'auth', 16, 32);
    const matchId = checkMatchId(input.matchId);
    const events = checkEvents(input.events);
    const userId = input.userId ?? null;
    if (userId !== null && !(typeof userId === 'string' && UUID.test(userId))) throw badRequest('userId must be a UUID', 'invalid_user');

    const { rows } = await this.db.query<{ inserted: boolean }>(UPSERT_SQL, [endpoint, p256dh, auth, matchId, userId, events, MAX_SUBSCRIPTIONS_PER_MATCH]);
    if (rows.length === 0) throw conflict(`This match already has the maximum of ${MAX_SUBSCRIPTIONS_PER_MATCH} push subscriptions`, 'subscription_limit');
    if (rows[0]!.inserted) this.subscriptions += 1;
  }

  async unsubscribe(endpoint: string): Promise<void> {
    if (typeof endpoint !== 'string' || endpoint.length === 0 || endpoint.length > MAX_ENDPOINT_LENGTH) {
      throw invalidSubscription('endpoint is required');
    }
    const res = await this.db.query('delete from push_subscriptions where endpoint = $1', [endpoint]);
    this.subscriptions = Math.max(0, this.subscriptions - res.rowCount);
  }

  async sendTest(endpoint: string): Promise<boolean> {
    if (!this.ready || typeof endpoint !== 'string' || endpoint.length > MAX_ENDPOINT_LENGTH) return false;
    const { rows } = await this.db.query<SubRow & { match_id: string }>(
      'select id, endpoint, p256dh, auth, match_id from push_subscriptions where endpoint = $1',
      [endpoint],
    );
    const row = rows[0];
    if (!row) return false;
    const outcome = await this.deliver(row, JSON.stringify(testPayload(row.match_id)));
    if (outcome === 'gone') await this.remove([row.id]);
    if (outcome === 'failed') this.log.warn({ err: this.lastError }, 'test push failed');
    return outcome === 'sent';
  }

  onBall(d: DeliveredBall): void {
    try {
      if (!this.ready || !d.ball.wicket) return;
      const matchId = d.ball.matchId;
      const active = this.running.get(matchId);
      if (active) {
        active.pending = d;
        return;
      }
      const state: FanoutState = { pending: null, done: Promise.resolve() };
      this.running.set(matchId, state);
      state.done = this.drain(matchId, d, state);
    } catch (err) {
      this.record(err, 'push onBall failed');
    }
  }

  stats(): Record<string, unknown> {
    // The subscription count is cached; reading stats refreshes it in the background.
    if (!this.counting && Date.now() - this.countedAt >= COUNT_TTL_MS) void this.recount();
    return {
      enabled: this.ready,
      subscriptions: this.subscriptions,
      sent: this.sent,
      failed: this.failed,
      removed: this.removed,
      lastError: this.lastError,
      lastFanoutMs: this.lastFanoutMs,
    };
  }

  /** Resolves once every scheduled fan-out has finished (tests, graceful shutdown). */
  async whenIdle(): Promise<void> {
    while (this.running.size > 0) await Promise.all([...this.running.values()].map((s) => s.done));
  }

  private async loadKeys(): Promise<{ keys: Keys; source: 'env' | 'database' }> {
    const { publicKey, privateKey } = this.cfg.vapid;
    if (publicKey || privateKey) {
      if (!publicKey || !privateKey) throw new Error('VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY must be set together');
      return { keys: { publicKey, privateKey }, source: 'env' };
    }
    const raw = await getOrCreateSetting(this.db, SETTING_KEY, () => JSON.stringify(webpush.generateVAPIDKeys()));
    const stored: unknown = JSON.parse(raw);
    if (!isRecord(stored) || typeof stored.publicKey !== 'string' || typeof stored.privateKey !== 'string') {
      throw new Error(`app_settings.${SETTING_KEY} is malformed`);
    }
    return { keys: { publicKey: stored.publicKey, privateKey: stored.privateKey }, source: 'database' };
  }

  private async sendWithWebPush(sub: PushSubscriptionInput, payload: string, options: PushSendOptions): Promise<void> {
    if (!this.keys) throw new Error('VAPID keys are not loaded');
    const vapidDetails = { subject: this.cfg.vapid.subject, ...this.keys };
    await webpush.sendNotification(sub, payload, { ...options, timeout: SEND_TIMEOUT_MS, vapidDetails });
  }

  private async drain(matchId: string, first: DeliveredBall, state: FanoutState): Promise<void> {
    await new Promise<void>((resolve) => setImmediate(resolve));
    let next: DeliveredBall | null = first;
    while (next) {
      try {
        await this.fanout(next);
      } catch (err) {
        this.record(err, 'wicket push fan-out failed');
      }
      next = state.pending;
      state.pending = null;
    }
    this.running.delete(matchId);
  }

  private async fanout(d: DeliveredBall): Promise<void> {
    const started = Date.now();
    const matchId = d.ball.matchId;
    const payload = JSON.stringify(wicketPayload(d));
    let recipients = 0;
    let delivered = 0;
    let gone = 0;
    let after = 0;
    for (;;) {
      const { rows } = await this.db.query<SubRow>(DUE_SQL, [matchId, after, THROTTLE_SECONDS, this.pageSize]);
      if (rows.length === 0) break;
      after = rows[rows.length - 1]!.id;
      const sentIds: number[] = [];
      const goneIds: number[] = [];
      await runPool(rows, this.concurrency, async (row) => {
        const outcome = await this.deliver(row, payload);
        if (outcome === 'sent') sentIds.push(row.id);
        else if (outcome === 'gone') goneIds.push(row.id);
      });
      recipients += rows.length;
      delivered += sentIds.length;
      gone += goneIds.length;
      await Promise.all([this.markSent(sentIds), this.remove(goneIds)]);
      if (rows.length < this.pageSize) break;
    }
    this.lastFanoutMs = Date.now() - started;
    const summary = { matchId, seq: d.ball.seq, recipients, sent: delivered, failed: recipients - delivered - gone, removed: gone, ms: this.lastFanoutMs };
    if (recipients > 0) this.log.info(summary, 'wicket push fan-out');
    else this.log.debug(summary, 'wicket push fan-out: nobody due');
  }

  private async deliver(sub: SubRow, payload: string): Promise<'sent' | 'gone' | 'failed'> {
    try {
      await this.sender({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload, SEND_OPTIONS);
      this.sent += 1;
      return 'sent';
    } catch (err) {
      const status = httpStatus(err);
      if (status === 404 || status === 410) return 'gone';
      this.failed += 1;
      this.lastError = describeError(err);
      return 'failed';
    }
  }

  // Only successful sends are stamped, so a failed subscriber is tried again on the next wicket.
  private async markSent(ids: number[]): Promise<void> {
    if (ids.length === 0) return;
    try {
      await this.db.query('update push_subscriptions set last_sent_at = now() where id = any($1::int[])', [ids]);
    } catch (err) {
      this.record(err, 'could not stamp last_sent_at');
    }
  }

  private async remove(ids: number[]): Promise<void> {
    if (ids.length === 0) return;
    try {
      const res = await this.db.query('delete from push_subscriptions where id = any($1::int[])', [ids]);
      this.removed += res.rowCount;
      this.subscriptions = Math.max(0, this.subscriptions - res.rowCount);
    } catch (err) {
      this.record(err, 'could not remove expired subscriptions');
    }
  }

  private async recount(): Promise<void> {
    this.counting = true;
    try {
      const { rows } = await this.db.query<{ n: number }>('select count(*)::int as n from push_subscriptions');
      this.subscriptions = rows[0]?.n ?? 0;
    } catch {
      // Keep the previous figure; the next stats() call after the TTL tries again.
    } finally {
      this.countedAt = Date.now();
      this.counting = false;
    }
  }

  private record(err: unknown, message: string): void {
    this.lastError = describeError(err);
    this.log.warn({ err: this.lastError }, message);
  }
}
