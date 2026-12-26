// Chat moderation against a fake LLM: the model can add blocks the rules missed but never lift one, and an unreachable
// or slow model leaves the chat running on the rules alone.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sleep, type ApiResponse, type Fan } from '../helpers/contract';
import { startFakeLlm, type FakeLlm } from '../helpers/fakeLlm';
import { createManualMatch, startTestServer, type TestServer } from '../helpers/server';
import { WsClient } from '../helpers/ws';

const BORDERLINE = 'honestly what a stupid decision by the umpire there';
const CLEAN = 'honestly what a lovely decision by the umpire there';
const BLOCKED_BY_RULES = 'you absolute idiot, go and die, worthless loser';

interface Rig {
  fake: FakeLlm;
  srv: TestServer;
  matchId: string;
  say(text: string, who?: Fan): Promise<ApiResponse>;
  moderationCalls(): number;
  stop(): Promise<void>;
}

async function rig(env: Record<string, string> = {}): Promise<Rig> {
  const fake = await startFakeLlm();
  const srv = await startTestServer({ simEnabled: false, aiProviders: { url: fake.url }, env: { AI_COMMENTARY: 'false', AI_MODERATION_TIMEOUT_MS: '400', ...env } });
  const matchId = await createManualMatch(srv, 2);
  return {
    fake,
    srv,
    matchId,
    // A fresh fan for every message: the chat rate limit is not what these tests are about.
    async say(text, who) {
      const fan = who ?? (await srv.signup());
      return srv.postJson(`/api/matches/${matchId}/chat`, { text }, fan.token);
    },
    moderationCalls: () => fake.calls.filter((c) => c.body.response_format?.json_schema?.name === 'moderation').length,
    async stop() {
      await srv.stop();
      await fake.close();
    },
  };
}

describe('the model adds blocks and never lifts them', () => {
  let r: Rig;

  beforeAll(async () => {
    r = await rig();
  });

  afterAll(async () => {
    await r?.stop();
  });

  it('blocks with 422 a message the rules let through when the model calls it abusive, and records why', async () => {
    const watcher = await WsClient.connect(r.srv.wsBase, { matchId: r.matchId });
    try {
      const res = await r.say(BORDERLINE);
      expect(res.status).toBe(422);
      expect(res.json).toMatchObject({ error: 'blocked_by_moderation', source: 'llm', category: 'harassment' });
      expect(r.moderationCalls()).toBe(1);
      await sleep(200);
      expect(watcher.ofType('chat')).toHaveLength(0);
      const { rows } = await r.srv.ctx.db.query<{ source: string; category: string; text: string }>('select source, category, text from moderation_events where text = $1', [BORDERLINE]);
      expect(rows).toEqual([{ source: 'llm', category: 'harassment', text: BORDERLINE }]);
      const history = await r.srv.getJson(`/api/matches/${r.matchId}/chat`);
      expect(history.json.messages.some((m: { text: string }) => m.text === BORDERLINE)).toBe(false);
    } finally {
      watcher.terminate();
    }
  });

  it('shows the model the message only as data inside random markers, never inside its instructions', async () => {
    const call = r.fake.calls.filter((c) => c.body.response_format?.json_schema?.name === 'moderation').at(-1)!;
    expect(call.system).not.toContain(BORDERLINE);
    const tag = /<<<MSG-([0-9a-f]{8})\n/.exec(call.user)?.[1];
    expect(tag, call.user).toBeTruthy();
    expect(call.user).toBe(`<<<MSG-${tag}\n${BORDERLINE}\nMSG-${tag}>>>`);
    expect(call.body.temperature).toBe(0);
  });

  it('remembers a block: the same message is refused again without asking the model', async () => {
    const before = r.moderationCalls();
    const res = await r.say(BORDERLINE);
    expect(res.status).toBe(422);
    expect(res.json.source).toBe('llm');
    expect(r.moderationCalls()).toBe(before);
  });

  it('lets a message through that both the rules and the model accept, and says the model looked at it', async () => {
    const res = await r.say(CLEAN);
    expect(res.status).toBe(201);
    expect(res.json.moderation).toEqual({ checkedBy: 'rules+llm', llmChecked: true });
  });

  it('keeps a message the rules block blocked even when the model would allow it, without asking the model', async () => {
    r.fake.setReply(() => JSON.stringify({ abusive: false, category: 'none', confidence: 0.99 }));
    try {
      const before = r.moderationCalls();
      const res = await r.say(BLOCKED_BY_RULES);
      expect(res.status).toBe(422);
      expect(res.json).toMatchObject({ source: 'rules', category: expect.any(String) });
      expect(r.moderationCalls()).toBe(before);
      // The model saying "fine" about a borderline message does let it through: it can only add blocks.
      const borderline = await r.say('well that was a rather stupid umpiring call there');
      expect(borderline.status).toBe(201);
    } finally {
      r.fake.setReply(null);
    }
  });

  it('ignores a model verdict it does not trust: low confidence or unknown shape means the rules decide', async () => {
    r.fake.setReply(() => JSON.stringify({ abusive: true, category: 'harassment', confidence: 0.2 }));
    const unsure = await r.say('quite a stupid decision by the umpire there');
    expect(unsure.status).toBe(201);
    r.fake.setReply(() => 'I am sorry, I cannot classify this.');
    const garbled = await r.say('another stupid decision by the umpire there');
    expect(garbled.status).toBe(201);
    r.fake.setReply(null);
  });

  it('blocks spam, contact details, sexual content and hate by rule, with the category in the answer', async () => {
    const cases: Array<[string, string]> = [
      ['join my telegram group for guaranteed win tips', 'spam'],
      ['call me on 9876543210 for tickets', 'pii'],
      ['send nudes please', 'sexual'],
      ['go back to pakistan you terrorists', 'hate'],
    ];
    for (const [text, category] of cases) {
      const res = await r.say(text);
      expect(res.status, text).toBe(422);
      expect(res.json.category, text).toBe(category);
    }
  });
});

describe('the model is down', () => {
  it('keeps chatting on the rules alone when the provider answers 500', async () => {
    const r = await rig();
    try {
      r.fake.setMode('status:500');
      const clean = await r.say(CLEAN);
      expect(clean.status).toBe(201);
      expect(clean.json.moderation).toEqual({ checkedBy: 'rules', llmChecked: false });
      const blocked = await r.say(BLOCKED_BY_RULES);
      expect(blocked.status).toBe(422);
      expect(blocked.json.source).toBe('rules');
      // Once the provider is known to be failing, messages no longer wait for it.
      const started = Date.now();
      for (let i = 0; i < 5; i++) expect((await r.say(`${CLEAN} number ${i}`)).status).toBe(201);
      expect(Date.now() - started).toBeLessThan(3000);
    } finally {
      await r.stop();
    }
  });

  it('does not wait longer than the moderation budget for a slow model', async () => {
    const r = await rig();
    try {
      r.fake.setMode('slow:5000');
      const started = Date.now();
      const res = await r.say(CLEAN);
      const took = Date.now() - started;
      expect(res.status).toBe(201);
      expect(res.json.moderation.llmChecked).toBe(false);
      expect(took).toBeLessThan(2500);
    } finally {
      await r.stop();
    }
  });

  it('keeps chatting when the provider cannot be reached at all', async () => {
    const r = await rig();
    try {
      await r.fake.close();
      const clean = await r.say(CLEAN);
      expect(clean.status).toBe(201);
      expect((await r.say(BLOCKED_BY_RULES)).status).toBe(422);
    } finally {
      await r.srv.stop();
    }
  });
});

describe('providers that must not see fan text', () => {
  it('never sends chat text to a provider marked as not allowed to receive it', async () => {
    const r = await rig({ OPENAI_COMPAT_ALLOW_USER_TEXT: 'false' });
    try {
      const res = await r.say(BORDERLINE);
      expect(res.status).toBe(201);
      expect(res.json.moderation.llmChecked).toBe(false);
      expect(r.fake.calls.filter((c) => c.user.includes(BORDERLINE))).toHaveLength(0);
      expect(r.moderationCalls()).toBe(0);
    } finally {
      await r.stop();
    }
  });
});
