/*
 * In-process Krikbuzz server for the security PoC tests: the same wiring as src/server/index.ts (startServer: loadConfig ->
 * createContext -> buildApp -> attachWebSocket -> listen) on 127.0.0.1:<random port>, in-memory PGlite, no simulator.
 */
import type { FastifyInstance } from 'fastify';
import { WebSocket } from 'ws';
import { loadConfig, type Config } from '../../src/server/config';
import type { AppContext } from '../../src/server/context';
import { startServer } from '../../src/server/http/server';
import { createLogger } from '../../src/server/logger';

export interface Running {
  ctx: AppContext;
  app: FastifyInstance;
  cfg: Config;
  port: number;
  base: string;
  /** JSON request helper: never throws on HTTP errors. */
  call(method: string, path: string, opts?: CallOptions): Promise<Reply>;
  /** Signs a fan up and returns its token. */
  signup(email?: string, password?: string, name?: string): Promise<{ token: string; id: string; email: string }>;
  /** Opens a WebSocket and resolves with the open socket, or with the HTTP status when the upgrade was refused. */
  ws(path: string, headers?: Record<string, string>, protocols?: string[]): Promise<WebSocket | number>;
  close(): Promise<void>;
}

export interface CallOptions {
  body?: unknown;
  rawBody?: string | Buffer;
  headers?: Record<string, string>;
  token?: string;
}

export interface Reply {
  status: number;
  headers: Headers;
  text: string;
  json: any;
}

export interface StartOptions {
  env?: Record<string, string>;
  tweak?: (cfg: Config) => void;
  /** Create the always-live match as a manual match so predictions, chat and ask have something to talk about. */
  demoMatch?: boolean;
}

let counter = 0;

export async function startApp(opts: StartOptions = {}): Promise<Running> {
  const cfg = loadConfig(
    { NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', SIM_ENABLED: 'false', LOG_LEVEL: 'silent', ...opts.env },
    { dotenv: false },
  );
  opts.tweak?.(cfg);
  const server = await startServer(cfg, createLogger('silent'));
  const { ctx, app, port } = server;
  if (opts.demoMatch !== false) await ctx.matches.ensureMatch('demo', { mode: 'manual', overs: 5 });
  const base = `http://127.0.0.1:${port}`;

  async function call(method: string, path: string, o: CallOptions = {}): Promise<Reply> {
    const headers: Record<string, string> = { ...o.headers };
    if (o.token) headers.authorization = `Bearer ${o.token}`;
    let body: string | Buffer | undefined = o.rawBody;
    if (o.body !== undefined) {
      body = JSON.stringify(o.body);
      headers['content-type'] ??= 'application/json';
    }
    const res = await fetch(base + path, { method, headers, body: body as never });
    const text = await res.text();
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: res.status, headers: res.headers, text, json };
  }

  return {
    ctx,
    app,
    cfg,
    port,
    base,
    call,
    async signup(email = `fan${++counter}-${Date.now().toString(36)}@example.com`, password = 'correct horse battery', name = 'Fan') {
      const r = await call('POST', '/api/auth/signup', { body: { email, password, name } });
      if (r.status !== 201) throw new Error(`signup failed: ${r.status} ${r.text}`);
      return { token: r.json.token as string, id: r.json.user.id as string, email };
    },
    ws(path, headers = {}, protocols = []) {
      return new Promise((resolve) => {
        const sock = new WebSocket(`ws://127.0.0.1:${port}${path}`, protocols, { headers });
        sock.once('open', () => resolve(sock));
        sock.once('unexpected-response', (_req, res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        sock.once('error', () => resolve(0));
      });
    },
    async close() {
      await server.close();
    },
  };
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Waits for the next WebSocket text frame that satisfies `pred`. */
export function nextFrame(sock: WebSocket, pred: (f: any) => boolean = () => true, timeoutMs = 3000): Promise<any | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      sock.off('message', onMsg);
      resolve(null);
    }, timeoutMs);
    const onMsg = (data: Buffer | string) => {
      let f: any;
      try {
        f = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (pred(f)) {
        clearTimeout(timer);
        sock.off('message', onMsg);
        resolve(f);
      }
    };
    sock.on('message', onMsg);
  });
}
