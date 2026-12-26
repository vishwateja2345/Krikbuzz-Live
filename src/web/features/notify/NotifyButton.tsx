import { useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError } from '../../client/http';
import { useLive } from '../../live/context';
import { describeError } from '../shared/errors';
import { BellIcon, SendIcon } from '../shared/icons';
import { useResource } from '../shared/useResource';
import {
  PushUnavailableError,
  currentEndpoint,
  isPushSupported,
  loadPushPref,
  requestNotificationPermission,
  savePushPref,
  subscribeToPush,
  unsubscribeFromPush,
  waitForServiceWorker,
} from './push';
import './notify.css';

interface PushKey {
  enabled: boolean;
  publicKey: string | null;
}

interface Message {
  tone: 'info' | 'error';
  text: string;
}

function failureMessage(err: unknown): string {
  if (err instanceof PushUnavailableError) return 'Alerts need the offline app to be active. Reload the page and try again.';
  if (err instanceof ApiError) return describeError(err);
  return 'Your browser could not register for push notifications. Try again later.';
}

/** Header-sized opt-in for wicket push notifications. Renders nothing when push is unavailable. */
export default function NotifyButton() {
  const { matchId } = useLive();
  const supported = useMemo(() => isPushSupported(), []);
  const config = useResource<PushKey>(supported ? 'push-key' : null, (signal) => api<PushKey>('/api/push/key', { signal }));
  const [on, setOn] = useState(() => supported && loadPushPref() && Notification.permission === 'granted');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  const rememberedOn = useRef(on);

  // The remembered choice is only a hint: switch it off when the browser no longer holds a subscription.
  useEffect(() => {
    if (!supported || !rememberedOn.current) return;
    let cancelled = false;
    navigator.serviceWorker.ready
      .then((registration) => registration.pushManager.getSubscription())
      .then((subscription) => {
        if (cancelled || subscription) return;
        savePushPref(false);
        setOn(false);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [supported]);

  // Confirmations fade on their own so the popover never lingers over the header; Escape clears it at once.
  useEffect(() => {
    if (!message) return;
    const id = setTimeout(() => setMessage(null), message.tone === 'error' ? 12_000 : 6_000);
    return () => clearTimeout(id);
  }, [message]);

  const publicKey = config.data?.enabled ? config.data.publicKey : null;
  if (!supported || !publicKey) return null;

  const turnOn = async () => {
    const permission = await requestNotificationPermission();
    if (permission === 'denied') {
      setMessage({ tone: 'error', text: 'Notifications are blocked for this site. Allow them in your browser settings to get wicket alerts.' });
      return;
    }
    if (permission !== 'granted') {
      setMessage({ tone: 'info', text: 'Notifications were not allowed, so wicket alerts stay off.' });
      return;
    }
    try {
      const registration = await waitForServiceWorker();
      const subscription = await subscribeToPush(registration, publicKey);
      await api('/api/push/subscribe', { body: { subscription: subscription.toJSON(), matchId, events: ['wicket'] } });
      savePushPref(true);
      setOn(true);
      setMessage({ tone: 'info', text: 'Wicket alerts are on.' });
    } catch (err) {
      setMessage({ tone: 'error', text: failureMessage(err) });
    }
  };

  const turnOff = async () => {
    let endpoint: string | null = null;
    try {
      endpoint = await unsubscribeFromPush(await waitForServiceWorker());
    } catch {
      /* no worker to ask: there is nothing left to unsubscribe locally */
    }
    savePushPref(false);
    setOn(false);
    // The server drops dead endpoints on its own, so a failed call here is harmless.
    if (endpoint) await api('/api/push/unsubscribe', { body: { endpoint } }).catch(() => undefined);
    setMessage({ tone: 'info', text: 'Wicket alerts are off.' });
  };

  const sendTest = async () => {
    try {
      const endpoint = await currentEndpoint(await waitForServiceWorker());
      if (!endpoint) {
        setMessage({ tone: 'error', text: 'No active subscription found. Turn the alerts off and on again.' });
        return;
      }
      const res = await api<{ ok: boolean }>('/api/push/test', { body: { endpoint } });
      setMessage(
        res.ok
          ? { tone: 'info', text: 'Test notification sent. It should appear in a few seconds.' }
          : { tone: 'error', text: 'The server could not send a test notification.' },
      );
    } catch (err) {
      setMessage({ tone: 'error', text: failureMessage(err) });
    }
  };

  const guarded = (action: () => Promise<void>) => async () => {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try {
      await action();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="notify"
      onKeyDown={(e) => {
        if (e.key === 'Escape') setMessage(null);
      }}
    >
      <button
        type="button"
        className="btn btn--secondary btn--sm notify__toggle"
        aria-pressed={on}
        aria-disabled={busy}
        onClick={guarded(on ? turnOff : turnOn)}
      >
        <BellIcon size={16} />
        <span className="notify__label">Wicket alerts</span>
        <span className="notify__state" aria-hidden="true">
          {on ? 'On' : 'Off'}
        </span>
      </button>
      {on ? (
        <button type="button" className="btn btn--ghost btn--sm notify__test" aria-disabled={busy} onClick={guarded(sendTest)}>
          <SendIcon size={16} />
          <span className="notify__label">Send test</span>
        </button>
      ) : null}
      <p className={message?.tone === 'error' ? 'notify__msg notify__msg--error' : 'notify__msg'} role="status">
        {message?.text}
      </p>
    </div>
  );
}
