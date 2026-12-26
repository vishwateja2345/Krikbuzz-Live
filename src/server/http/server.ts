import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import type { WebSocketServer } from 'ws';
import type { Config } from '../config';
import { createContext, type AppContext } from '../context';
import type { Logger } from '../logger';
import { buildApp } from './app';
import { attachWebSocket } from './ws';

/** WebSocket clients that have not answered the close frame this long after shutdown began are cut off. */
const CLIENT_CLOSE_GRACE_MS = 1500;

export interface RunningServer {
  app: FastifyInstance;
  ctx: AppContext;
  wss: WebSocketServer;
  port: number;
  /**
   * Graceful stop. WebSocket clients are told to go away (1001) before the HTTP server is closed: an upgraded socket keeps
   * a Node http server open for as long as it lives, so closing HTTP first would wait for the clients, which never leave.
   */
  close(): Promise<void>;
}

/** Builds everything, listens on cfg.port and starts the background work (simulator, commentary, janitor). */
export async function startServer(cfg: Config, log?: Logger): Promise<RunningServer> {
  const ctx = await createContext(cfg, log);
  try {
    const app = await buildApp(ctx);
    const wss = attachWebSocket(app.server, ctx);
    await app.listen({ port: cfg.port, host: cfg.host });
    await ctx.startBackground();
    const port = (app.server.address() as AddressInfo).port;
    let closing: Promise<void> | undefined;
    return {
      app,
      ctx,
      wss,
      port,
      close() {
        closing ??= (async () => {
          ctx.runner.stop();
          await ctx.hub.stop();
          const cutOff = setTimeout(() => {
            for (const client of wss.clients) client.terminate();
          }, CLIENT_CLOSE_GRACE_MS);
          try {
            await app.close();
          } finally {
            clearTimeout(cutOff);
          }
          await ctx.close();
        })();
        return closing;
      },
    };
  } catch (err) {
    await ctx.close().catch(() => undefined);
    throw err;
  }
}
