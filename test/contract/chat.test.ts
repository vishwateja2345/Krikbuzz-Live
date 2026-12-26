// Contract checks for fan chat (M5): realtime delivery, 5 messages per 10 s per fan, AI moderation answering 422.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EXTERNAL_BASE_URL, openTarget, sleep, unique, type ContractTarget, type Fan } from '../helpers/contract';
import { WsClient } from '../helpers/ws';

let t: ContractTarget;
const chatUrl = () => `/api/matches/${t.matchId}/chat`;
const say = (who: Fan, text: string) => t.postJson(chatUrl(), { text }, who.token);
const REALTIME_MS = EXTERNAL_BASE_URL ? 3000 : 1000;

beforeAll(async () => {
  t = await openTarget({ kind: 'cadence' });
});

afterAll(async () => {
  await t?.close();
});

describe('posting', () => {
  it('stores a normal message (201) and shows it in real time on another fan\'s WebSocket', async () => {
    const [alice, bob] = await Promise.all([t.signup(), t.signup()]);
    const bobSocket = await WsClient.connect(t.wsBase, { token: bob.token });
    const anonymous = await WsClient.connect(t.wsBase);
    try {
      const text = `What a stunning over, loving this match! ${unique()}`;
      const sent = Date.now();
      const res = await say(alice, text);
      expect(res.status).toBe(201);
      expect(res.json.message).toMatchObject({ text, name: alice.name, userId: alice.user.id });
      for (const [who, socket] of [['bob', bobSocket], ['anonymous', anonymous]] as const) {
        const frame = await socket.waitForFrame('chat', (d) => d.message.id === res.json.message.id, REALTIME_MS);
        expect(frame.data.message.text, who).toBe(text);
        expect(frame.wall - sent, `${who}: chat delivery (ms)`).toBeLessThan(REALTIME_MS);
      }
      const history = await t.getJson(`${chatUrl()}?limit=50`);
      expect(history.status).toBe(200);
      expect(history.json.messages.some((m: { id: number }) => m.id === res.json.message.id)).toBe(true);
    } finally {
      bobSocket.terminate();
      anonymous.terminate();
    }
  });

  it('needs a signed-in fan: 401 without a token', async () => {
    const res = await t.postJson(chatUrl(), { text: 'hello' });
    expect(res.status).toBe(401);
  });

  it('rejects an empty, blank, overlong or non-text message with 400', async () => {
    const who = await t.signup();
    for (const body of [{ text: '' }, { text: '   ' }, { text: 'x'.repeat(281) }, { text: 42 }, {}]) {
      const res = await t.postJson(chatUrl(), body, who.token);
      expect(res.status, JSON.stringify(body).slice(0, 40)).toBe(400);
    }
  });
});

describe('moderation', () => {
  const abusive = {
    english: 'you absolute idiot, go and die, worthless loser',
    'english, with profanity': 'shut the fuck up you moron',
    hinglish: 'abe chutiya kahin ka, bhosdike',
    'hinglish, with insults': 'tu pagal hai kutta, teri maa ki',
    'a threat': 'I will kill you after the match',
    'a Hinglish threat': 'maar dunga tujhe stadium ke bahar',
  };

  it('answers 422 to abusive messages (English, Hinglish, threats) and never broadcasts them', async () => {
    const [poster, watcher] = await Promise.all([t.signup(), t.signup()]);
    const socket = await WsClient.connect(t.wsBase, { token: watcher.token });
    try {
      for (const [kind, text] of Object.entries(abusive)) {
        const res = await say(poster, text);
        expect(res.status, kind).toBe(422);
      }
      await sleep(300);
      expect(socket.ofType('chat')).toHaveLength(0);
      const history = await t.getJson(`${chatUrl()}?limit=200`);
      for (const text of Object.values(abusive)) expect(history.json.messages.some((m: { text: string }) => m.text === text)).toBe(false);
    } finally {
      socket.terminate();
    }
  });

  it('lets banter through: strong words about the cricket are not abuse', async () => {
    const who = await t.signup();
    for (const text of ['Kill it Rohit! murdered that over', 'Bumrah is destroying them', 'Arre waah kya shot tha yaar']) {
      const res = await say(who, text);
      expect(res.status, text).toBe(201);
    }
  });

  it('does not charge a blocked message against the fan\'s allowance', async () => {
    const who = await t.signup();
    for (let i = 0; i < 3; i++) expect((await say(who, abusive.english)).status).toBe(422);
    for (let i = 1; i <= 5; i++) expect((await say(who, `Clean message ${i}`)).status).toBe(201);
    expect((await say(who, 'Clean message 6')).status).toBe(429);
  });
});

describe('rate limit: 5 messages per 10 seconds per fan', () => {
  it('accepts exactly 5 of 8 rapid messages, then 429 with Retry-After, and recovers once the window has passed', async () => {
    const who = await t.signup();
    const statuses: number[] = [];
    let limited: Awaited<ReturnType<typeof say>> | undefined;
    for (let i = 1; i <= 8; i++) {
      const res = await say(who, `Rapid message ${i}`);
      statuses.push(res.status);
      if (res.status === 429) limited ??= res;
    }
    expect(statuses).toEqual([201, 201, 201, 201, 201, 429, 429, 429]);
    const retryAfter = Number(limited!.headers.get('retry-after'));
    expect(Number.isInteger(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(10);
    expect(limited!.json.error).toBe('rate_limited');

    await sleep(retryAfter * 1000 + 300);
    const again = await say(who, 'Back after the pause');
    expect(again.status).toBe(201);
  }, 30_000);

  it('holds when the 8 messages arrive at the same instant: still exactly 5 accepted', async () => {
    const who = await t.signup();
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => say(who, `Burst message ${i + 1}`)));
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 201)).toHaveLength(5);
    expect(statuses.filter((s) => s === 429)).toHaveLength(3);
  });

  it('counts per fan: one fan being limited does not stop another', async () => {
    const [noisy, quiet] = await Promise.all([t.signup(), t.signup()]);
    for (let i = 1; i <= 6; i++) await say(noisy, `Noise ${i}`);
    expect((await say(noisy, 'One more')).status).toBe(429);
    expect((await say(quiet, 'I can still talk')).status).toBe(201);
  });
});
