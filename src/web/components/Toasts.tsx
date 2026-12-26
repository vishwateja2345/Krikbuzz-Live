import { useEffect, type ComponentType } from 'react';
import { isLiveTs, toastFor } from '../lib/events';
import { cx } from '../lib/cx';
import { serverNow } from '../lib/serverClock';
import { useLive } from '../live/context';
import { toasts, useToasts, type ToastKind } from '../state/toasts';
import { IconBell, IconBoundary, IconClose, IconWicket } from './icons';

const ICONS: Record<ToastKind, ComponentType<{ size?: number }>> = {
  wicket: IconWicket,
  six: IconBoundary,
  four: IconBoundary,
  info: IconBell,
  success: IconBoundary,
};

/** Turns live wickets, sixes and fours into toasts; replays after a reconnect are not live and stay silent. */
export function useBallToasts(): void {
  const { subscribe } = useLive();
  useEffect(
    () =>
      subscribe((event) => {
        if (event.type !== 'ball' || !isLiveTs(event.ts, serverNow())) return;
        const toast = toastFor(event);
        // The screen-reader announcer already speaks these, so the toast itself stays silent.
        if (toast) toasts.push({ kind: toast.kind, title: toast.title, text: toast.text, announce: false });
      }),
    [subscribe],
  );
}

export function ToastViewport() {
  const items = useToasts();
  return (
    <div className="toasts">
      {items.map((t) => {
        const Icon = ICONS[t.kind];
        return (
          <div key={t.id} className={cx('toast', `toast--${t.kind}`)} role="status" aria-live={t.announce ? 'polite' : 'off'}>
            <span className="toast__icon">
              <Icon size={20} />
            </span>
            <div className="toast__body">
              {t.title && <strong className="toast__title">{t.title}</strong>}
              <span className="toast__text">{t.text}</span>
            </div>
            {t.action && (
              <button type="button" className="btn btn--primary btn--sm" onClick={t.action.onClick}>
                {t.action.label}
              </button>
            )}
            <button type="button" className="btn btn--ghost btn--sm btn--icon toast__close" aria-label="Dismiss notification" onClick={() => toasts.dismiss(t.id)}>
              <IconClose size={16} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
