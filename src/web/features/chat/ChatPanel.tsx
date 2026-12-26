import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ChatMessageDTO } from '../../../shared/types';
import { api } from '../../client/http';
import { useAuth } from '../../auth/context';
import { useLive } from '../../live/context';
import { PanelEmpty, PanelError, PanelLoading } from '../shared/PanelStates';
import { isoTime, relativeTime, useNow } from '../shared/time';
import { useResource } from '../shared/useResource';
import { useServerEvents } from '../shared/useServerEvents';
import { ChatComposer } from './ChatComposer';
import { mergeMessages } from './chatModel';
import './chat.css';

const NEAR_BOTTOM_PX = 32;

export default function ChatPanel() {
  const { matchId, connection } = useLive();
  const { user } = useAuth();
  const headingId = useId();
  const history = useResource<{ messages: ChatMessageDTO[] }>(matchId, (signal) =>
    api<{ messages: ChatMessageDTO[] }>(`/api/matches/${matchId}/chat?limit=50`, { signal }),
  );
  const [live, setLive] = useState<ChatMessageDTO[]>([]);
  const [unseen, setUnseen] = useState(0);
  const now = useNow();
  const logRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const shownCount = useRef(0);
  const lastConnection = useRef(connection);

  const messages = useMemo(
    () => mergeMessages(history.data?.messages ?? [], live).filter((m) => m.matchId === matchId),
    [history.data, live, matchId],
  );

  useServerEvents((event) => {
    if (event.type === 'chat' && event.matchId === matchId) setLive((prev) => mergeMessages(prev, [event.message]));
  });

  // Chat events sent while the socket was down are gone: fetch the latest page again once it is back.
  useEffect(() => {
    const before = lastConnection.current;
    lastConnection.current = connection;
    if (connection === 'live' && (before === 'reconnecting' || before === 'offline')) history.reload();
  }, [connection, history.reload]);

  useLayoutEffect(() => {
    const log = logRef.current;
    if (!log) return;
    const added = messages.length - shownCount.current;
    shownCount.current = messages.length;
    if (added <= 0) return;
    if (stickToBottom.current) log.scrollTop = log.scrollHeight;
    else setUnseen((n) => n + added);
  }, [messages, history.loading]);

  const onScroll = () => {
    const log = logRef.current;
    if (!log) return;
    const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < NEAR_BOTTOM_PX;
    stickToBottom.current = nearBottom;
    if (nearBottom) setUnseen(0);
  };

  const jumpToLatest = () => {
    const log = logRef.current;
    stickToBottom.current = true;
    setUnseen(0);
    if (log) {
      log.scrollTop = log.scrollHeight;
      log.focus();
    }
  };

  const onSent = (message: ChatMessageDTO) => {
    stickToBottom.current = true;
    setLive((prev) => mergeMessages(prev, [message]));
  };

  return (
    <section className="card chat" aria-labelledby={headingId}>
      <h2 id={headingId} className="card__title">
        Fan chat
      </h2>
      {history.loading ? (
        <PanelLoading rows={4} label="Loading chat" />
      ) : history.error && !history.data ? (
        <PanelError message={history.error} onRetry={history.reload} />
      ) : (
        <div className="chat__logwrap">
          <div
            ref={logRef}
            className="chat__log panel-focusable"
            role="log"
            aria-live="polite"
            aria-relevant="additions"
            aria-label="Chat messages"
            tabIndex={0}
            onScroll={onScroll}
          >
            {messages.length === 0 ? (
              <PanelEmpty title="No messages yet" hint="Be the first to say something about the match." />
            ) : (
              <ul className="list chat__list">
                {messages.map((m) => {
                  const mine = user?.id === m.userId;
                  return (
                    <li key={m.id} className={mine ? 'chat__msg chat__msg--mine' : 'chat__msg'}>
                      <div className="chat__meta">
                        <span className="chat__author">{mine ? 'You' : m.name}</span>
                        <time className="chat__time muted" dateTime={isoTime(m.ts)}>
                          {relativeTime(m.ts, now)}
                        </time>
                      </div>
                      <p className="chat__text">{m.text}</p>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
          {unseen > 0 ? (
            <button type="button" className="btn btn--primary btn--sm chat__pill" onClick={jumpToLatest}>
              New messages
            </button>
          ) : null}
        </div>
      )}
      <ChatComposer matchId={matchId} onSent={onSent} />
      <p className="muted chat__note">Chat is checked by AI moderation</p>
    </section>
  );
}
