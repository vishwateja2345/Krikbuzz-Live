import type { ComponentType } from 'react';
import type { ConnectionState } from '../live/context';
import { IconLive, IconOffline, IconSync } from './icons';

const META: Record<ConnectionState, { text: string; Icon: ComponentType<{ size?: number }> }> = {
  live: { text: 'Live', Icon: IconLive },
  connecting: { text: 'Connecting...', Icon: IconSync },
  reconnecting: { text: 'Reconnecting...', Icon: IconSync },
  offline: { text: 'Offline', Icon: IconOffline },
};

/** Connection state as text plus an icon whose shape differs per state, so colour is never the only signal. */
export function ConnectionBadge({ state }: { state: ConnectionState }) {
  const { text, Icon } = META[state];
  return (
    <span className={`conn conn--${state}`} role="status">
      <Icon size={16} />
      <span>{text}</span>
    </span>
  );
}
