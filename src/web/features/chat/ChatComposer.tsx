import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import type { ChatMessageDTO } from '../../../shared/types';
import { api, ApiError } from '../../client/http';
import { useAuth } from '../../auth/context';
import { toasts } from '../../state/toasts';
import { describeError } from '../shared/errors';
import { SendIcon } from '../shared/icons';
import { LiveRegion } from '../shared/PanelStates';
import { useCountdownSeconds } from '../shared/useCountdown';
import { MAX_CHAT_LENGTH, moderationReason } from './chatModel';

type ComposerError = { kind: 'blocked' | 'failed'; text: string } | { kind: 'rate' };

interface ChatComposerProps {
  matchId: string;
  /** Called with the server-confirmed message (never an optimistic copy). */
  onSent(message: ChatMessageDTO): void;
}

export function ChatComposer({ matchId, onSent }: ChatComposerProps) {
  const { user, openAuth } = useAuth();
  const uid = useId();
  const inputId = `${uid}-input`;
  const countId = `${uid}-count`;
  const errorId = `${uid}-error`;
  const [text, setText] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<ComposerError | null>(null);
  const [retryUntil, setRetryUntil] = useState<number | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const inflight = useRef(false);
  const wait = useCountdownSeconds(retryUntil);

  useEffect(() => {
    if (retryUntil !== null && wait === 0) {
      setRetryUntil(null);
      setError((e) => (e?.kind === 'rate' ? null : e));
      setAnnouncement('You can send messages again.');
    }
  }, [retryUntil, wait]);

  useEffect(() => {
    const el = inputRef.current;
    if (!el || el.scrollHeight === 0) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, [text, user]);

  if (!user) {
    return (
      <div className="chat__composer">
        <button
          type="button"
          className="btn btn--primary chat__signin"
          // openAuth settles once the dialog is gone and the page is interactive again, so the focus lands.
          onClick={async () => {
            if (await openAuth('Sign in to chat')) inputRef.current?.focus();
          }}
        >
          Sign in to chat
        </button>
      </div>
    );
  }

  const remaining = MAX_CHAT_LENGTH - text.length;
  const canSend = text.trim().length > 0 && !pending && wait === 0;
  const blocked = error !== null && error.kind !== 'rate';

  const fail = (err: unknown) => {
    if (err instanceof ApiError && err.status === 422 && err.code === 'blocked_by_moderation') {
      setError({ kind: 'blocked', text: `Message blocked by AI moderation: ${moderationReason(err.body?.category)}` });
    } else if (err instanceof ApiError && err.status === 429) {
      const seconds = err.retryAfterSeconds ?? 5;
      setRetryUntil(Date.now() + seconds * 1000);
      setError({ kind: 'rate' });
      setAnnouncement(`Slow down. You can send again in ${seconds} seconds.`);
    } else if (err instanceof ApiError && err.status === 401) {
      // The 401 has already signed the fan out, which swaps this form for "Sign in to chat": a toast says why.
      toasts.push({ kind: 'info', text: 'Your session expired. Sign in again to keep chatting.', key: 'session-expired' });
      setError({ kind: 'failed', text: 'Your session expired. Sign in again to keep chatting.' });
    } else {
      setError({ kind: 'failed', text: describeError(err, 'Could not send your message. Please try again.') });
    }
  };

  const send = async () => {
    const body = text.trim();
    if (!body || inflight.current || wait > 0) return;
    inflight.current = true;
    setPending(true);
    setError(null);
    setAnnouncement('');
    try {
      const res = await api<{ message: ChatMessageDTO }>(`/api/matches/${matchId}/chat`, { body: { text: body } });
      setText('');
      onSent(res.message);
    } catch (err) {
      fail(err);
    } finally {
      inflight.current = false;
      setPending(false);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
    e.preventDefault();
    void send();
  };

  return (
    <form
      className="chat__composer"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <label htmlFor={inputId} className="sr-only">
        Message
      </label>
      <div className="chat__row">
        <textarea
          id={inputId}
          ref={inputRef}
          className="input chat__input"
          rows={1}
          maxLength={MAX_CHAT_LENGTH}
          placeholder="Say something about the match"
          enterKeyHint="send"
          value={text}
          aria-invalid={blocked ? true : undefined}
          aria-describedby={error ? `${countId} ${errorId}` : countId}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
        />
        <button type="submit" className="btn btn--primary chat__send" aria-disabled={!canSend}>
          <SendIcon />
          <span className="sr-only">Send</span>
        </button>
      </div>
      <p id={countId} className={remaining <= 20 ? 'chat__count chat__count--low' : 'chat__count'}>
        <span aria-hidden="true">{remaining}</span>
        <span className="sr-only">{remaining} characters left</span>
      </p>
      {error?.kind === 'rate' && wait > 0 ? (
        <p id={errorId} className="chat__error" role="timer" aria-live="off">{`Slow down - you can send again in ${wait}s`}</p>
      ) : blocked ? (
        <p id={errorId} className="chat__error" role="alert">
          {error.text}
        </p>
      ) : null}
      <LiveRegion message={announcement} />
    </form>
  );
}
