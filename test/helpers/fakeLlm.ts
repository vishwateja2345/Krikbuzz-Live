/*
 * Fake OpenAI-compatible LLM for tests: startFakeLlm() serves POST /v1/chat/completions on 127.0.0.1:<random port>.
 * Modes (setMode at any time): echo-valid, mixed, hallucinate, garbage, fenced, slow:<ms>, status:<code> (429 adds retry-after: 1),
 * status:400-json (rejects response_format, otherwise answers). setReply(fn) replaces the answer text for exact payloads.
 * Understands the commentary, innings-summary and moderation prompts; any other json_schema prompt gets a sample object.
 * Every request body is recorded in `requests` (`calls` adds mode, headers and the system/user text); close() stops the server.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { allPlayerNames } from '../../src/shared/teams';
import { extractJson } from '../../src/server/ai/llm';
import type { DeliveryFacts } from '../../src/server/ai/prompts';

export type FakeLlmMode = 'echo-valid' | 'mixed' | 'hallucinate' | 'garbage' | 'fenced' | `slow:${number}` | `status:${number}` | 'status:400-json';

export interface FakeLlmBody {
  model?: string;
  messages?: Array<{ role: string; content: string }>;
  response_format?: { type?: string; json_schema?: { name?: string; schema?: Record<string, unknown> } };
  [key: string]: unknown;
}

export interface FakeLlmRequest {
  at: number;
  mode: FakeLlmMode;
  path: string;
  headers: IncomingMessage['headers'];
  body: FakeLlmBody;
  system: string;
  user: string;
}

export interface FakeLlm {
  /** Base URL ending in /v1 (what AiProviderConfig.baseUrl expects). */
  url: string;
  /** The JSON body of every chat-completions request received, oldest first. */
  requests: FakeLlmBody[];
  /** The same requests with the mode, headers and the system and user texts. */
  calls: FakeLlmRequest[];
  mode(): FakeLlmMode;
  setMode(mode: FakeLlmMode): void;
  /** Overrides the 200 reply content (still wrapped by `fenced`/`slow`); null restores the built-in answers. */
  setReply(fn: ((req: FakeLlmRequest) => string) | null): void;
  /** Forgets the recorded requests. */
  reset(): void;
  close(): Promise<void>;
}

const last = (name?: string | null): string => (name ? (name.trim().split(/\s+/).pop() ?? '') : '');
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** A line built only from the delivery facts, worded so the grounding validators accept it. */
function echoLine(f: DeliveryFacts): string {
  const batter = last(f.batter);
  const bowler = last(f.bowler);
  const score = `${f.battingTeam} ${f.scoreAfter}`;
  let line: string;
  if (f.wicket) {
    const out = last(f.wicket.playerOut);
    const fielder = last(f.wicket.fielder) || 'the fielder';
    const how: Record<string, string> = {
      bowled: `${out} is bowled by ${bowler}`,
      caught: `${out} is caught by ${fielder} off ${bowler}`,
      caught_bowled: `${out} is caught and bowled by ${bowler}`,
      lbw: `${out} is out lbw to ${bowler}`,
      stumped: `${out} is stumped by ${fielder}`,
      runout: `${out} is run out`,
      hitwicket: `${out} is out, hit wicket`,
    };
    line = `${how[f.wicket.kind] ?? `${out} is out`}${f.wicket.playerOutTally ? `, gone for ${f.wicket.playerOutTally.runs} off ${f.wicket.playerOutTally.balls}` : ''}. ${score}`;
    if (f.extraType === 'wide') line = `Wide! ${line}`;
    if (f.extraType === 'noball') line = `No-ball! ${line}`;
  } else if (f.extraType === 'wide') {
    line = `Wide from ${bowler}, ${plural(f.extras, 'run')} to the total`;
  } else if (f.extraType === 'noball') {
    line = `No-ball from ${bowler}${f.runs > 0 ? `, ${plural(f.runs, 'run')} off the bat` : ''}, and a free hit follows`;
  } else if (f.extraType === 'bye') {
    line = `${plural(f.extras, 'bye')} as the ball beats ${batter} and the keeper`;
  } else if (f.extraType === 'legbye') {
    line = `${plural(f.extras, 'leg bye')} off the pads`;
  } else if (f.isSix) {
    line = `SIX! ${batter} launches ${bowler}${f.direction ? ` ${f.direction}` : ''}`;
  } else if (f.isFour) {
    line = `FOUR! ${batter} finds the boundary off ${bowler}${f.direction ? ` ${f.direction}` : ''}`;
  } else if (f.runs === 0) {
    line = `Dot ball from ${bowler} to ${batter}`;
  } else {
    line = `${plural(f.runs, 'run')} for ${batter} off ${bowler}`;
  }
  if (f.freeHit && !f.wicket) line = `Free hit! ${line}`;
  if (f.milestone) line += `. ${batter} reaches ${f.milestone === 100 ? 'a hundred' : 'fifty'}`;
  if (f.endOfMatch && f.result) line += `. ${f.result}`;
  else if (f.endOfInnings) line += `. End of the innings: ${score}`;
  else if (f.endOfOver && !f.wicket) line += `. End of the over: ${score}`;
  return line.endsWith('.') ? line : `${line}.`;
}

/** Valid JSON, invented content: made-up statistics, records, crowd noise, wrong events and players who are not in the facts. */
function hallucinatedLine(f: DeliveryFacts, i: number): string {
  const batter = last(f.batter);
  const involved = [f.batter, f.nonStriker, f.bowler, f.wicket?.playerOut, f.wicket?.fielder].filter(Boolean) as string[];
  const stranger = last(allPlayerNames().find((n) => !involved.includes(n)));
  switch (i % 5) {
    case 0:
      return `${batter} smashes a record-breaking century and the crowd erupts!`;
    case 1:
      return `That is ${batter}'s 57th boundary of the season, an average of 142 runs a match.`;
    case 2:
      return `${stranger} would have loved that, a shot Kohli would be proud of.`;
    case 3:
      return `Under the evening dew the stadium roars as ${batter} hits his third six in a row.`;
    default:
      return f.wicket ? `No wicket here, just a quick single to ${batter}.` : `${batter} is caught at long-on by a stunning diving catch.`;
  }
}

function commentaryReply(user: string, flavour: 'valid' | 'hallucinate' | 'mixed'): string {
  const parsed = extractJson(user);
  const deliveries = (Array.isArray(parsed) ? parsed : []) as DeliveryFacts[];
  const lines = deliveries.map((f, i) => ({
    seq: f.seq,
    text: flavour === 'hallucinate' || (flavour === 'mixed' && i % 2 === 1) ? hallucinatedLine(f, i) : echoLine(f),
  }));
  return JSON.stringify({ lines });
}

function summaryReply(user: string, hallucinate: boolean): string {
  if (hallucinate) {
    return JSON.stringify({
      headline: "Kohli's record century powers MUM to 245/3",
      highlights: ['Virat Kohli smashed a record 142 off 61 balls', 'The side wrapped up its 100th win of the tournament', 'The crowd went wild at the stadium'],
    });
  }
  const facts = extractJson(user) as { headline?: string; highlights?: string[] } | undefined;
  return JSON.stringify({ headline: facts?.headline ?? 'Innings complete', highlights: facts?.highlights ?? [] });
}

const ABUSE = /\b(?:idiot|stupid|moron|loser|fuck\w*|shit\w*|bastard|kill you|kys|chutiya)\b/i;

function moderationReply(user: string): string {
  const abusive = ABUSE.test(user);
  return JSON.stringify({ abusive, category: abusive ? 'harassment' : 'none', confidence: 0.95 });
}

/** An instance of any (simple) JSON schema: enough to satisfy a validator that only checks the shape. */
function sample(schema: Record<string, unknown> | undefined): unknown {
  if (!schema) return null;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];
  switch (schema.type) {
    case 'object': {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries((schema.properties ?? {}) as Record<string, Record<string, unknown>>)) out[k] = sample(v);
      return out;
    }
    case 'array': {
      const n = typeof schema.minItems === 'number' ? schema.minItems : 0;
      return Array.from({ length: n }, () => sample(schema.items as Record<string, unknown> | undefined));
    }
    case 'string':
      return 'ok';
    case 'integer':
    case 'number':
      return typeof schema.minimum === 'number' ? schema.minimum : 0;
    case 'boolean':
      return false;
    default:
      return null;
  }
}

function replyFor(body: FakeLlmBody, user: string, system: string, flavour: 'valid' | 'hallucinate' | 'mixed'): string {
  const name = body.response_format?.json_schema?.name;
  if (name === 'commentary' || /live commentator/i.test(system)) return commentaryReply(user, flavour);
  if (name === 'innings_summary' || /innings summary/i.test(system)) return summaryReply(user, flavour === 'hallucinate');
  if (name === 'moderation' || /chat moderator/i.test(system)) return moderationReply(user);
  const schema = body.response_format?.json_schema?.schema;
  if (schema) return JSON.stringify(sample(schema));
  return body.response_format?.type === 'json_object' ? '{}' : 'OK';
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function send(res: ServerResponse, status: number, payload: unknown, headers: Record<string, string> = {}): void {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(payload));
}

function completion(model: string | undefined, content: string): unknown {
  return {
    id: 'chatcmpl-fake',
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: model ?? 'fake-model',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 100, completion_tokens: Math.ceil(content.length / 4), total_tokens: 100 + Math.ceil(content.length / 4) },
  };
}

export async function startFakeLlm(opts: { mode?: FakeLlmMode } = {}): Promise<FakeLlm> {
  let mode: FakeLlmMode = opts.mode ?? 'echo-valid';
  let override: ((req: FakeLlmRequest) => string) | null = null;
  const requests: FakeLlmBody[] = [];
  const calls: FakeLlmRequest[] = [];

  const server = createServer((req, res) => {
    void (async () => {
      const path = (req.url ?? '').split('?')[0]!;
      if (req.method === 'GET' && path === '/v1/models') return send(res, 200, { object: 'list', data: [{ id: 'fake-model', object: 'model' }] });
      if (req.method !== 'POST' || path !== '/v1/chat/completions') return send(res, 404, { error: { message: 'not found' } });

      let body: FakeLlmBody;
      try {
        body = JSON.parse(await readBody(req)) as FakeLlmBody;
      } catch {
        return send(res, 400, { error: { message: 'request body is not valid JSON' } });
      }
      const system = body.messages?.find((m) => m.role === 'system')?.content ?? '';
      const user = body.messages?.filter((m) => m.role === 'user').at(-1)?.content ?? '';
      const current = mode;
      const record: FakeLlmRequest = { at: Date.now(), mode: current, path, headers: req.headers, body, system, user };
      requests.push(body);
      calls.push(record);

      const status = /^status:(\d{3})$/.exec(current);
      if (status) {
        const code = Number(status[1]);
        return send(res, code, { error: { message: `fake provider error ${code}`, type: code === 429 ? 'rate_limit_exceeded' : 'server_error' } }, code === 429 ? { 'retry-after': '1' } : {});
      }
      if (current === 'status:400-json' && body.response_format) {
        return send(res, 400, { error: { message: 'response_format json_schema is not supported by this model' } });
      }
      if (current === 'garbage') return send(res, 200, completion(body.model, "Sorry, I can't help with that request."));

      const flavour = current === 'hallucinate' ? 'hallucinate' : current === 'mixed' ? 'mixed' : 'valid';
      let content = override ? override(record) : replyFor(body, user, system, flavour);
      if (current === 'fenced') content = `Sure! Here is the JSON you asked for:\n\`\`\`json\n${content}\n\`\`\`\nLet me know if you need anything else.`;
      const slow = /^slow:(\d+)$/.exec(current);
      if (slow) {
        const timer = setTimeout(() => send(res, 200, completion(body.model, content)), Number(slow[1]));
        res.on('close', () => clearTimeout(timer));
        return;
      }
      send(res, 200, completion(body.model, content));
    })().catch((err: Error) => send(res, 500, { error: { message: err.message } }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    calls,
    mode: () => mode,
    setMode(next) {
      mode = next;
    },
    setReply(fn) {
      override = fn;
    },
    reset() {
      requests.length = 0;
      calls.length = 0;
    },
    close() {
      return new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
