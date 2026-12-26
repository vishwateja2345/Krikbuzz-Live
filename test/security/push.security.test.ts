/*
 * SEC review - web push endpoints (SSRF / outbound reflector) and request-input hygiene (500s from unvalidated input).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { startApp, type Running } from './harness';

const apps: Running[] = [];
const boot = async (opts: Parameters<typeof startApp>[0] = {}): Promise<Running> => {
  const app = await startApp(opts);
  apps.push(app);
  return app;
};
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close().catch(() => undefined)));
});

const P256DH = `B${'A'.repeat(86)}`; // 65 bytes, base64url
const AUTH = 'A'.repeat(22); // 16 bytes
const subscribe = (app: Running, endpoint: string, extra: Record<string, unknown> = {}) =>
  app.call('POST', '/api/push/subscribe', { body: { subscription: { endpoint, keys: { p256dh: P256DH, auth: AUTH } }, matchId: 'demo', ...extra } });

describe('SEC-PUSH', () => {
  it('Regression [M]: only real push services may be subscribed (a hostile https host or a DNS name for 127.0.0.1 / 169.254.169.254 is refused)', async () => {
    const app = await boot();
    const accepted: string[] = [];
    for (const endpoint of [
      'https://attacker.example.net/collect?x=1',
      'https://victim.example.org/admin/reset',
      'https://127.0.0.1.nip.io/x',
      'https://169.254.169.254.nip.io/latest/meta-data',
      'https://myapp.flycast/x',
    ]) {
      const r = await subscribe(app, endpoint);
      if (r.status === 201) accepted.push(endpoint);
    }
    // Each accepted endpoint is POSTed to (with a VAPID JWT) on every wicket and by /api/push/test: an outbound HTTP reflector.
    expect(accepted, 'endpoints the server will now POST to').toEqual([]);
  });

  it('SOLID: genuine browser push-service endpoints are still accepted', async () => {
    const app = await boot();
    for (const endpoint of [
      'https://fcm.googleapis.com/fcm/send/dQw4w9WgXcQ:APA91bHun4MxP5egoKMwt2KZFBaFUH',
      'https://updates.push.services.mozilla.com/wpush/v2/gAAAAABhXyz',
      'https://web.push.apple.com/QGTEsT8nfAbCdEfGhIjKlMnOpQrStUv',
      'https://wns2-par02p.notify.windows.com/w/?token=BQYAAAAbCdEfGhIjKl',
    ]) {
      expect((await subscribe(app, endpoint)).status, endpoint).toBe(201);
    }
  });

  it('SOLID: IP literals in every spelling, internal names, plain http, credentials and ports are refused', async () => {
    const app = await boot();
    for (const endpoint of [
      'https://[::1]/x',
      'https://[::ffff:127.0.0.1]/x',
      'https://[fd00::1]/x',
      'https://0x7f.1/x',
      'https://2130706433/x',
      'https://017700000001/x',
      'https://127.1/x',
      'https://localhost./x',
      'https://metadata.google.internal/x',
      'https://printer.local/x',
      'http://fcm.googleapis.com/fcm/send/x',
      'https://user:pw@fcm.googleapis.com/fcm/send/x',
      'https://fcm.googleapis.com:8443/fcm/send/x',
      'https://fcm.googleapis.com\\@evil.example/x',
      'javascript:alert(1)',
      'file:///etc/passwd',
    ]) {
      expect((await subscribe(app, endpoint)).status, endpoint).toBe(400);
    }
  });

  it('SOLID: /api/push/test only ever contacts an endpoint that is already subscribed (no open relay)', async () => {
    const app = await boot();
    const r = await app.call('POST', '/api/push/test', { body: { endpoint: 'https://attacker.example.net/never-subscribed' } });
    expect(r.json).toEqual({ ok: false });
    expect(app.ctx.push.stats().failed).toBe(0); // nothing was sent
  });

  it('Regression [L]: NUL bytes in push inputs are client errors, not 500s', async () => {
    const app = await boot();
    const cases: Array<[string, unknown]> = [
      ['/api/push/unsubscribe', { endpoint: 'https://x.example.com/a\u0000b' }],
      ['/api/push/test', { endpoint: 'https://x.example.com/a\u0000b' }],
      ['/api/push/subscribe', { matchId: 'a\u0000b', subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: P256DH, auth: AUTH } } }],
    ];
    const statuses: Record<string, number> = {};
    for (const [path, body] of cases) statuses[path] = (await app.call('POST', path, { body })).status;
    expect(Object.values(statuses).filter((s) => s >= 500), JSON.stringify(statuses)).toEqual([]);
  });
});
