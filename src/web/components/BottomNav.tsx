import type { ComponentType } from 'react';
import { SCREENS, type ScreenId } from '../state/screens';
import { IconAsk, IconChat, IconLive, IconScorecard, IconTarget } from './icons';

const ICONS: Record<ScreenId, ComponentType<{ size?: number }>> = {
  live: IconLive,
  scorecard: IconScorecard,
  predict: IconTarget,
  chat: IconChat,
  ask: IconAsk,
};

/** Fixed bottom navigation for phones. The page reserves `var(--bottom-nav)` of bottom padding for it. */
export function BottomNav({ active, onSelect }: { active: ScreenId; onSelect(id: ScreenId): void }) {
  return (
    <nav className="bottom-nav" aria-label="Match sections">
      {SCREENS.map(({ id, label }) => {
        const Icon = ICONS[id];
        return (
          <button key={id} type="button" className="bottom-nav__item" aria-current={active === id ? 'page' : undefined} onClick={() => onSelect(id)}>
            <Icon size={22} />
            <span className="bottom-nav__label">{label}</span>
          </button>
        );
      })}
    </nav>
  );
}
