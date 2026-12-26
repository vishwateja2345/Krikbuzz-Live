import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import type { AppContext } from '../context';
import { MATCH_ID } from './helpers';

function reject(socket: Duplex, status: number, code: string, message: string): void {
  const body = JSON.stringify({ error: code, message });
  socket.write(
    `HTTP/1.1 ${status} ${status === 404 ? 'Not Found' : status === 429 ? 'Too Many Requests' : 'Bad Request'}\r\n` +
      `Connection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
  socket.destroy();
}

function clientIp(req: IncomingMessage, trustProxy: false | number): string {
  if (trustProxy) {
    const fwd = req.headers['x-forwarded-for'];
    const address = (Array.isArray(fwd) ? fwd[0] : fwd)?.split(',').at(-trustProxy)?.trim();
    if (address) return address;
  }
  return req.socket.remoteAddress ?? 'unknown';
}

/**
 * GET /ws?matchId=<id>&since=<seq>. Public. An optional bearer subprotocol only identifies the fan so the server can send
 * them their own prediction results. All sequencing/replay logic lives in Hub.
 */
export function attachWebSocket(server: Server, ctx: AppContext): WebSocketServer {
  const { cfg, hub, tokens, matches, log } = ctx;
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 1024, clientTracking: true,
    handleProtocols: (protocols) => protocols.has('krikbuzz.v1') ? 'krikbuzz.v1' : false });

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => undefined);
    void (async () => {
      let url: URL;
      try {
        url = new URL(req.url ?? '/', 'http://localhost');
      } catch {
        return reject(socket, 400, 'bad_request', 'Malformed URL');
      }
      if (url.pathname !== '/ws') return reject(socket, 404, 'not_found', 'Use /ws');
      const matchId = url.searchParams.get('matchId') ?? cfg.sim.matchId;
      if (!MATCH_ID.test(matchId)) return reject(socket, 404, 'match_not_found', 'Unknown match');
      const sinceRaw = url.searchParams.get('since');
      let since: number | undefined;
      if (sinceRaw !== null && sinceRaw !== '') {
        if (!/^\d{1,10}$/.test(sinceRaw) || Number(sinceRaw) > 2_000_000_000) return reject(socket, 400, 'invalid_since', 'since must be a non-negative integer');
        since = Number(sinceRaw);
      }
      const ip = clientIp(req, cfg.trustProxy);
      if (hub.connectionsFrom(ip) >= cfg.ws.maxPerIp) return reject(socket, 429, 'too_many_connections', 'Too many connections from this address');
      if (!(await matches.exists(matchId))) return reject(socket, 404, 'match_not_found', `Match ${matchId} not found`);
      let userId: string | null = null;
      const protocols = req.headers['sec-websocket-protocol']?.split(',').map(p => p.trim()) ?? [];
      const token = protocols.includes('krikbuzz.v1') ? protocols.find(p => p.startsWith('bearer.'))?.slice(7) : undefined;
      if (token) {
        const claims = await tokens.verify(token);
        userId = claims?.sub ?? null;
      }
      if (socket.destroyed) return;
      // Recheck after async lookups so concurrent upgrades cannot all claim the last slot.
      if (hub.connectionsFrom(ip) >= cfg.ws.maxPerIp) return reject(socket, 429, 'too_many_connections', 'Too many connections from this address');
      wss.handleUpgrade(req, socket, head, (ws) => {
        ctx.touch(matchId);
        void hub.attach(ws, { matchId, since, userId, ip });
      });
    })().catch((err: Error) => {
      log.warn({ err: err.message }, 'websocket upgrade failed');
      if (!socket.destroyed) reject(socket, 400, 'bad_request', 'Upgrade failed');
    });
  });
  return wss;
}
