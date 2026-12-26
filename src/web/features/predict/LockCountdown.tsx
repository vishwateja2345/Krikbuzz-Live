import { useState } from 'react';
import { useDeadline } from '../shared/useCountdown';

interface LockCountdownProps {
  /** Deliveries until the over starts and locks. */
  balls: number;
  ballIntervalMs: number;
  /** Restarts the countdown (a new ball arrived, or another over was chosen). */
  resetKey: string | number;
}

export function LockCountdown({ balls, ballIntervalMs, resetKey }: LockCountdownProps) {
  const { msLeft } = useDeadline(balls * ballIntervalMs, resetKey);
  const seconds = Math.ceil(msLeft / 1000);
  // Keep the full window stable across ball ticks for the selected over.
  const [windowBalls] = useState(balls);
  const totalMs = windowBalls * ballIntervalMs;
  const percent = totalMs > 0 ? Math.min(100, (msLeft / totalMs) * 100) : 0;
  return (
    <div className="predict__lock">
      <p className="predict__lock-text" role="timer">
        {seconds > 0 ? `Over locks in about ${seconds}s` : 'Over locks with the next ball'}
      </p>
      <div className="predict__bar" aria-hidden="true">
        <div className="predict__bar-fill" style={{ width: `${percent}%` }} />
      </div>
    </div>
  );
}
