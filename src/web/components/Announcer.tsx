import { useEffect, useRef, useState } from 'react';
import { ballAnnouncements, isLiveTs, overRuns } from '../lib/events';
import { teamLabel } from '../lib/format';
import { serverNow } from '../lib/serverClock';
import { useLive } from '../live/context';
import { getAnnounceEveryBall } from '../state/settings';

const MAX_MESSAGES = 4;
const CLEAR_AFTER_MS = 10_000;

interface Message {
  id: number;
  text: string;
}

/**
 * One visually hidden polite live region. Wickets, boundaries, end of over, innings summaries and match end are
 * always spoken; every ball too when the setting is on. Balls replayed after a reconnect are never spoken.
 */
export function Announcer() {
  const { subscribe, balls, match } = useLive();
  const [messages, setMessages] = useState<Message[]>([]);
  const latest = useRef({ balls, match });
  const nextId = useRef(1);

  useEffect(() => {
    latest.current = { balls, match };
  }, [balls, match]);

  useEffect(() => {
    const say = (text: string) => setMessages((prev) => [...prev, { id: nextId.current++, text }].slice(-MAX_MESSAGES));
    return subscribe((event) => {
      if (event.type === 'ball') {
        if (!isLiveTs(event.ts, serverNow())) return;
        const { balls: seen, match: m } = latest.current;
        for (const text of ballAnnouncements(event, {
          everyBall: getAnnounceEveryBall(),
          overRuns: overRuns(seen, event),
          teamName: (code) => teamLabel(m, code).name,
        })) {
          say(text);
        }
      } else if (event.type === 'innings_summary') {
        say(`Innings summary. ${event.summary.headline}`);
      }
    });
  }, [subscribe]);

  useEffect(() => {
    if (messages.length === 0) return;
    const timer = setTimeout(() => setMessages([]), CLEAR_AFTER_MS);
    return () => clearTimeout(timer);
  }, [messages]);

  return (
    <div className="sr-only" aria-live="polite" aria-atomic="false">
      {messages.map((m) => (
        <p key={m.id}>{m.text}</p>
      ))}
    </div>
  );
}
