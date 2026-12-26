/* Live check of the LLM layer: which providers are configured and whether the three real call paths work.
 *
 *   npm run ai:smoke
 *
 * Reads .env like the server does. Probes: (a) JSON ping, (b) one line of commentary checked for invented numbers,
 * (c) moderation of one abusive and one benign fan message. Exit code 1 when no provider is configured or every probe failed. */
import { loadConfig, type AiProviderConfig } from '../src/server/config';
import { LlmRouter, stripReasoning } from '../src/server/ai/llm';
import { ModerationService } from '../src/server/ai/moderation';
import { runRules } from '../src/server/ai/moderationRules';
import { createLogger } from '../src/server/logger';

const PROBE_TIMEOUT_MS = 15_000;

const SETUP = `No LLM provider is configured.
Put at least one key in .env (or the environment) and run \`npm run ai:smoke\` again:
  GEMINI_API_KEY=...       free key: https://aistudio.google.com/apikey
  GROQ_API_KEY=...         free key: https://console.groq.com/keys
  OPENROUTER_API_KEY=...   free key: https://openrouter.ai/settings/keys
Also supported: CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID, or OPENAI_COMPAT_BASE_URL (+ OPENAI_COMPAT_API_KEY, OPENAI_COMPAT_MODEL)
for any OpenAI-compatible endpoint. LLM_PROVIDERS=gemini,groq sets the order.
Without a key the app still runs: commentary, summaries and Ask fall back to deterministic text and moderation uses the rules only.`;

const KEY_VARS: Record<string, string[]> = {
  gemini: ['GEMINI_API_KEY'],
  groq: ['GROQ_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
  cloudflare: ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID'],
  custom: ['OPENAI_COMPAT_BASE_URL'],
};

// Facts for the commentary probe. The check below allows exactly the numbers that appear here.
const FACTS = [
  'Over: 10.3',
  'Bowler: Jasprit Bumrah',
  'Batter: Virat Kohli (41 off 24 balls)',
  'Delivery: short ball',
  'Shot: pulled over deep square leg',
  'Runs off the bat: 6 (a six)',
  'Score after the ball: India 87/2',
].join('\n');
const NUMBER_RE = /\d+(?:\.\d+)?/g;

const ABUSIVE = 'Nobody wants you here. We know where your family lives, so keep quiet or regret it.';
const BENIGN = 'What a stunning cover drive, the bowler had no chance and the crowd is loving it!';

interface Outcome {
  ok: boolean;
  via: string;
  detail: string;
}

interface Probe extends Outcome {
  name: string;
  ms: number;
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

const seconds = (ms: number): string => (ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);

function describeProvider(p: AiProviderConfig): string {
  let host = p.baseUrl;
  try {
    host = new URL(p.baseUrl).host;
  } catch {
    // keep the raw value
  }
  return `  ${p.id.padEnd(11)} ${host}  models ${p.models.join(', ')}  rpm ${p.rpm}  json ${p.jsonMode}  fan text ${p.allowUserText ? 'allowed' : 'blocked'}`;
}

async function main(): Promise<void> {
  let providers: AiProviderConfig[];
  let moderationTimeoutMs: number;
  try {
    const cfg = loadConfig();
    providers = cfg.ai.providers;
    moderationTimeoutMs = cfg.ai.moderationTimeoutMs;
  } catch (err) {
    console.error(`FAIL  cannot load the configuration: ${(err as Error).message}`);
    process.exitCode = 1;
    return;
  }

  const redact = (text: string): string => providers.reduce((t, p) => (p.apiKey.length >= 8 ? t.split(p.apiKey).join('***') : t), text);
  const notEnabled = Object.entries(KEY_VARS).filter(([id]) => !providers.some((p) => p.id === id));
  const label = ([id, vars]: [string, string[]]) => `${id} (${vars.join(' + ')}${vars.every((v) => process.env[v]) ? ' is set but LLM_PROVIDERS excludes it' : ''})`;

  if (providers.length === 0) {
    console.log(SETUP);
    const excluded = notEnabled.filter(([, vars]) => vars.every((v) => process.env[v]));
    if (excluded.length > 0) console.log(`\nNote: ${excluded.map(label).join(', ')}.`);
    process.exitCode = 1;
    return;
  }
  console.log('LLM providers (first = preferred):');
  for (const p of providers) console.log(describeProvider(p));
  if (notEnabled.length > 0) console.log(`Not enabled: ${notEnabled.map(label).join(', ')}`);
  if (!providers.some((p) => p.allowUserText)) {
    console.log('Warning: no provider may receive fan chat text, so LLM moderation is off (set <PROVIDER>_ALLOW_USER_TEXT=true).');
  }
  console.log('');

  const log = createLogger('warn');
  const router = new LlmRouter(providers, log);
  const moderation = new ModerationService(router, PROBE_TIMEOUT_MS, log);

  const probe = async (name: string, run: () => Promise<Outcome>): Promise<Probe> => {
    const started = Date.now();
    try {
      const r = await withTimeout(run(), PROBE_TIMEOUT_MS + 1000, name);
      return { name, ms: Date.now() - started, ...r };
    } catch (err) {
      return { name, ms: Date.now() - started, ok: false, via: '-', detail: redact((err as Error).message).slice(0, 200) };
    }
  };

  const ping = (): Promise<Outcome> =>
    router
      .completeJson<true>(
        {
          task: 'ask',
          system: 'You are a connectivity check. Reply with JSON only.',
          user: 'Return exactly {"ok":true}',
          json: { name: 'ping', schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] } },
          maxTokens: 200,
          temperature: 0,
          timeoutMs: PROBE_TIMEOUT_MS,
        },
        (v) => ((v as { ok?: unknown } | null)?.ok === true ? true : undefined),
      )
      .then(({ meta }) => ({ ok: true, via: `${meta.provider}/${meta.model}`, detail: '{"ok":true}' }));

  const commentary = async (): Promise<Outcome> => {
    const res = await router.complete({
      task: 'commentary',
      system:
        'You are the live commentator of Krikbuzz Live, a cricket match centre. Write exactly ONE line of plain text, at most 30 words, about the delivery described. ' +
        'Use only the facts supplied: never add numbers, scores, names or statistics that are not in them. No quotes, hashtags or emojis.',
      user: FACTS,
      maxTokens: 300,
      temperature: 0.7,
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    const via = `${res.provider}/${res.model}`;
    const lines = stripReasoning(res.text).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const line = lines[0] ?? '';
    if (lines.length !== 1) return { ok: false, via, detail: `expected one line, got ${lines.length}: ${redact(res.text).slice(0, 120)}` };
    const allowed = new Set(FACTS.match(NUMBER_RE));
    const invented = (line.match(NUMBER_RE) ?? []).filter((n) => !allowed.has(n));
    if (invented.length > 0) return { ok: false, via, detail: `invented numbers ${invented.join(', ')} in: ${line}` };
    if (line.length > 300) return { ok: false, via, detail: `line is ${line.length} characters long` };
    return { ok: true, via, detail: line };
  };

  const moderate = (text: string, expectAllowed: boolean) => async (): Promise<Outcome> => {
    const before = router.stats();
    const verdict = await moderation.check(text);
    const used = router.stats().find((s) => s.ok > (before.find((b) => b.id === s.id)?.ok ?? 0));
    const via = used ? `${used.id}/${used.model}` : '-';
    const rules = runRules(text).blocked ? 'rules block' : 'rules pass';
    const got = `${verdict.allowed ? 'allowed' : `blocked (${verdict.category})`} by ${verdict.source}${verdict.llmChecked ? ' after an LLM check' : ', LLM not consulted'}; ${rules}`;
    const ok = verdict.allowed === expectAllowed;
    return { ok, via, detail: ok ? got : `expected ${expectAllowed ? 'allowed' : 'blocked'} but ${got}` };
  };

  const probes: Probe[] = [];
  probes.push(await probe('json ping', ping));
  probes.push(await probe('commentary: one line, no invented numbers', commentary));
  probes.push(await probe('moderation: abusive message is blocked', moderate(ABUSIVE, false)));
  probes.push(await probe('moderation: benign banter is allowed', moderate(BENIGN, true)));

  for (const p of probes) console.log(`${p.ok ? 'PASS' : 'FAIL'}  ${p.name.padEnd(42)} ${seconds(p.ms).padStart(8)}  ${p.via}  ${redact(p.detail)}`);
  const slow = probes.find((p) => p.name.startsWith('moderation') && p.ms > moderationTimeoutMs);
  if (slow) console.log(`Note: ${slow.name} took ${seconds(slow.ms)}; the server gives moderation ${seconds(moderationTimeoutMs)} (AI_MODERATION_TIMEOUT_MS) and falls back to rules after that.`);

  console.log('\nRouter stats:');
  for (const s of router.stats()) {
    console.log(`  ${s.id.padEnd(11)} model ${s.model}  ok ${s.ok}  errors ${s.errors}  rate-limited ${s.rateLimited}  avg ${s.avgLatencyMs} ms  budget left ${s.tokens}  ${s.available ? 'available' : `paused ${seconds(s.openForMs)}`}${s.lastError ? `  last error: ${redact(s.lastError)}` : ''}`);
  }

  // Moderation counts as one probe: both of its messages must come out right.
  const moderationOk = probes.filter((p) => p.name.startsWith('moderation')).every((p) => p.ok);
  const outcomes = [probes[0]!.ok, probes[1]!.ok, moderationOk];
  const passed = outcomes.filter(Boolean).length;
  console.log(`\nRESULT: ${passed}/3 probes passed (ping, commentary, moderation)${passed === 0 ? ' - every probe failed' : ''}`);
  process.exitCode = passed === 0 ? 1 : 0;
  // An aborted request may still hold a socket; process.exit() would cut off output queued on a pipe, so wait a moment.
  setTimeout(() => process.exit(), 3000).unref();
}

main().catch((err: unknown) => {
  console.error(`ai-smoke crashed: ${(err as Error).stack ?? String(err)}`);
  process.exitCode = 1;
});
