import type { ConnectionState } from '../live/context';
import { formatCount } from '../lib/format';
import NotifyButton from '../features/notify/NotifyButton';
import { ConnectionBadge } from './ConnectionBadge';
import { IconBall, IconEye } from './icons';
import { SettingsMenu } from './SettingsMenu';
import { UserMenu } from './UserMenu';

export interface HeaderProps {
  connection: ConnectionState;
  viewers: number;
}

export function Header({ connection, viewers }: HeaderProps) {
  return (
    <header className="header">
      <h1 className="brand">
        <IconBall className="brand__ball" />
        <span className="brand__name">Krikbuzz</span> <span className="brand__live">Live</span>
      </h1>
      <div className="header__status">
        <ConnectionBadge state={connection} />
        {viewers > 0 && (
          <span className="viewers">
            <IconEye size={16} />
            <span className="num">{formatCount(viewers)}</span>
            <span className="sr-only"> watching</span>
          </span>
        )}
      </div>
      <div className="header__tools">
        <NotifyButton />
        <SettingsMenu />
      </div>
      <div className="header__user">
        <UserMenu />
      </div>
    </header>
  );
}
