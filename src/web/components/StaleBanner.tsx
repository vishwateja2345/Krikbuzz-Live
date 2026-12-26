import { formatClock } from '../lib/format';
import type { ConnectionState } from '../live/context';
import { IconOffline, IconSync } from './icons';

/** Shown only when the scorecard on screen came from the offline cache and the connection is not healthy. */
export function StaleBanner({ stale, updatedAt, connection }: { stale: boolean; updatedAt: number | null; connection: ConnectionState }) {
  if (!stale || updatedAt === null) return null;
  if (connection === 'live' || connection === 'connecting') return null;
  const offline = connection === 'offline';
  return (
    <div className="banner banner--warn" role="status">
      {offline ? <IconOffline size={18} /> : <IconSync size={18} />}
      <span>{`${offline ? 'Offline' : 'Reconnecting'} - showing the scorecard saved at ${formatClock(updatedAt)}`}</span>
    </div>
  );
}
