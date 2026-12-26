import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mockFetch, renderApp } from '../../shared/__tests__/testkit';
import NotifyButton from '../NotifyButton';
import { PUSH_PREF_KEY } from '../push';

const KEY = 'GET /api/push/key';
const SUBSCRIBE = 'POST /api/push/subscribe';
const UNSUBSCRIBE = 'POST /api/push/unsubscribe';
const TEST = 'POST /api/push/test';
const ENDPOINT = 'https://push.example/abc';

const win = window as unknown as Record<string, unknown>;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (navigator as unknown as Record<string, unknown>).serviceWorker;
  delete win.PushManager;
  delete win.Notification;
  localStorage.clear();
});

function installPush(opts: { permission?: NotificationPermission; request?: NotificationPermission; subscribed?: boolean } = {}) {
  let current: typeof subscription | null = null;
  const subscription = {
    endpoint: ENDPOINT,
    options: { applicationServerKey: null },
    toJSON: () => ({ endpoint: ENDPOINT, keys: { p256dh: 'p256dh-key', auth: 'auth-key' } }),
    unsubscribe: vi.fn(async () => {
      current = null;
      return true;
    }),
  };
  if (opts.subscribed) current = subscription;
  const pushManager = {
    getSubscription: vi.fn(async () => current),
    subscribe: vi.fn(async (_options: PushSubscriptionOptionsInit) => {
      current = subscription;
      return subscription;
    }),
  };
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { ready: Promise.resolve({ pushManager }) } });
  const requestPermission = vi.fn(async () => opts.request ?? 'granted');
  win.PushManager = class {};
  win.Notification = Object.assign(function Notification() {}, { permission: opts.permission ?? 'default', requestPermission });
  return { subscription, pushManager, requestPermission };
}

const ENABLED = { [KEY]: { body: { enabled: true, publicKey: 'AQAB' } } };
const toggle = () => screen.findByRole('button', { name: 'Wicket alerts' });

describe('NotifyButton', () => {
  it('renders nothing when the browser cannot do push notifications', () => {
    const net = mockFetch(ENABLED);
    const { container } = renderApp(<NotifyButton />);
    expect(container.innerHTML).toBe('');
    expect(net.calls(KEY)).toHaveLength(0);
  });

  it('renders nothing when the server has push switched off', async () => {
    installPush();
    const net = mockFetch({ [KEY]: { body: { enabled: false, publicKey: null } } });
    const { container } = renderApp(<NotifyButton />);

    await waitFor(() => expect(net.calls(KEY)).toHaveLength(1));
    await waitFor(() => expect(container.innerHTML).toBe(''));
  });

  it('shows a compact toggle that starts off', async () => {
    installPush();
    mockFetch(ENABLED);
    renderApp(<NotifyButton />);

    const button = await toggle();
    expect(button.getAttribute('aria-pressed')).toBe('false');
    expect(button.textContent).toBe('Wicket alertsOff');
    expect(screen.queryByRole('button', { name: 'Send test' })).toBeNull();
  });

  it('asks permission, subscribes with the server key and registers the wicket alerts', async () => {
    const push = installPush();
    const user = userEvent.setup();
    const net = mockFetch({ ...ENABLED, [SUBSCRIBE]: { status: 201, body: { ok: true } } });
    renderApp(<NotifyButton />);

    await user.click(await toggle());

    expect(await screen.findByText('Wicket alerts are on.')).toBeTruthy();
    expect(push.requestPermission).toHaveBeenCalledTimes(1);
    const options = push.pushManager.subscribe.mock.calls[0]![0];
    expect(options.userVisibleOnly).toBe(true);
    expect([...(options.applicationServerKey as Uint8Array)]).toEqual([1, 0, 1]);
    expect(net.calls(SUBSCRIBE)[0]?.body).toEqual({
      subscription: { endpoint: ENDPOINT, keys: { p256dh: 'p256dh-key', auth: 'auth-key' } },
      matchId: 'demo',
      events: ['wicket'],
    });
    expect((await toggle()).getAttribute('aria-pressed')).toBe('true');
    expect(localStorage.getItem(PUSH_PREF_KEY)).toBe('1');
    expect(screen.getByRole('button', { name: 'Send test' })).toBeTruthy();
  });

  it('sends a test notification to this device', async () => {
    installPush({ permission: 'granted', subscribed: true });
    localStorage.setItem(PUSH_PREF_KEY, '1');
    const user = userEvent.setup();
    const net = mockFetch({ ...ENABLED, [TEST]: { body: { ok: true } } });
    renderApp(<NotifyButton />);

    await user.click(await screen.findByRole('button', { name: 'Send test' }));

    expect(await screen.findByText('Test notification sent. It should appear in a few seconds.')).toBeTruthy();
    expect(net.calls(TEST)[0]?.body).toEqual({ endpoint: ENDPOINT });
  });

  it('reports when the server could not send the test', async () => {
    installPush({ permission: 'granted', subscribed: true });
    localStorage.setItem(PUSH_PREF_KEY, '1');
    const user = userEvent.setup();
    mockFetch({ ...ENABLED, [TEST]: { body: { ok: false } } });
    renderApp(<NotifyButton />);

    await user.click(await screen.findByRole('button', { name: 'Send test' }));
    expect(await screen.findByText('The server could not send a test notification.')).toBeTruthy();
  });

  it('turns alerts off by unsubscribing here and telling the server', async () => {
    const push = installPush({ permission: 'granted', subscribed: true });
    localStorage.setItem(PUSH_PREF_KEY, '1');
    const user = userEvent.setup();
    const net = mockFetch({ ...ENABLED, [UNSUBSCRIBE]: { body: { ok: true } } });
    renderApp(<NotifyButton />);

    const button = await toggle();
    expect(button.getAttribute('aria-pressed')).toBe('true');
    await user.click(button);

    expect(await screen.findByText('Wicket alerts are off.')).toBeTruthy();
    expect(push.subscription.unsubscribe).toHaveBeenCalledTimes(1);
    expect(net.calls(UNSUBSCRIBE)[0]?.body).toEqual({ endpoint: ENDPOINT });
    expect(button.getAttribute('aria-pressed')).toBe('false');
    expect(localStorage.getItem(PUSH_PREF_KEY)).toBe('0');
    expect(screen.queryByRole('button', { name: 'Send test' })).toBeNull();
  });

  it('explains how to unblock notifications when the fan refuses', async () => {
    const push = installPush({ request: 'denied' });
    const user = userEvent.setup();
    const net = mockFetch(ENABLED);
    renderApp(<NotifyButton />);

    await user.click(await toggle());

    expect(await screen.findByText(/Notifications are blocked for this site/)).toBeTruthy();
    expect((await toggle()).getAttribute('aria-pressed')).toBe('false');
    expect(push.pushManager.subscribe).not.toHaveBeenCalled();
    expect(net.calls(SUBSCRIBE)).toHaveLength(0);
  });

  it('does not prompt again when the browser already blocks notifications', async () => {
    const push = installPush({ permission: 'denied' });
    const user = userEvent.setup();
    mockFetch(ENABLED);
    renderApp(<NotifyButton />);

    await user.click(await toggle());
    expect(await screen.findByText(/Notifications are blocked for this site/)).toBeTruthy();
    expect(push.requestPermission).not.toHaveBeenCalled();
  });

  it('shows a friendly message when the server rejects the subscription', async () => {
    installPush();
    const user = userEvent.setup();
    mockFetch({ ...ENABLED, [SUBSCRIBE]: { status: 500, body: { error: 'internal', message: 'boom' } } });
    renderApp(<NotifyButton />);

    await user.click(await toggle());
    expect(await screen.findByText('The server had a problem. Please try again in a moment.')).toBeTruthy();
    expect((await toggle()).getAttribute('aria-pressed')).toBe('false');
    expect(localStorage.getItem(PUSH_PREF_KEY)).toBeNull();
  });

  it('forgets a remembered choice when the browser no longer holds a subscription', async () => {
    installPush({ permission: 'granted', subscribed: false });
    localStorage.setItem(PUSH_PREF_KEY, '1');
    mockFetch(ENABLED);
    renderApp(<NotifyButton />);

    const button = await toggle();
    await waitFor(() => expect(button.getAttribute('aria-pressed')).toBe('false'));
    expect(localStorage.getItem(PUSH_PREF_KEY)).toBe('0');
  });
});
