import { useEffect, useId, useRef, useState, type FocusEvent } from 'react';
import { useInstallPrompt } from '../pwa/useInstallPrompt';
import { useAnnounceEveryBall, useMatchAnimations } from '../state/settings';
import { IconDownload, IconSliders } from './icons';

/** Settings button with a small non-modal popover: Esc closes it and returns focus, so does tabbing out or clicking away. */
export function SettingsMenu() {
  const [open, setOpen] = useState(false);
  const [announceEveryBall, setAnnounceEveryBall] = useAnnounceEveryBall();
  const [matchAnimations, setMatchAnimations] = useMatchAnimations();
  const install = useInstallPrompt();
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const panelId = useId();

  useEffect(() => {
    if (!open) return;
    panel.current?.querySelector<HTMLElement>('input')?.focus();
    const onPointerDown = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const onBlur = (e: FocusEvent<HTMLDivElement>) => {
    const next = e.relatedTarget as Node | null;
    if (next && !e.currentTarget.contains(next)) setOpen(false);
  };

  // The prompt takes over the screen, so the menu closes first and focus waits on its button.
  const installApp = () => {
    setOpen(false);
    button.current?.focus();
    void install.promptInstall();
  };

  return (
    <div className="popover" ref={root} onBlur={onBlur}>
      <button
        ref={button}
        type="button"
        className="btn btn--ghost btn--icon"
        aria-label="Settings"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen((v) => !v)}
      >
        <IconSliders />
        {install.canInstall && <span className="popover__dot" aria-hidden="true" />}
      </button>
      {open && (
        <div ref={panel} id={panelId} role="dialog" aria-label="Settings" className="popover__panel">
          <h2 className="popover__title">Settings</h2>
          <label className="switch">
            <input type="checkbox" role="switch" checked={announceEveryBall} onChange={(e) => setAnnounceEveryBall(e.target.checked)} />
            <span className="switch__track" aria-hidden="true">
              <span className="switch__thumb" />
            </span>
            <span className="switch__text">
              <span className="switch__label">Announce every ball to screen readers</span>
              <span className="switch__hint muted">Wickets, boundaries and the end of each over are always announced.</span>
            </span>
          </label>
          <label className="switch">
            <input type="checkbox" role="switch" checked={matchAnimations} onChange={(e) => setMatchAnimations(e.target.checked)} />
            <span className="switch__track" aria-hidden="true">
              <span className="switch__thumb" />
            </span>
            <span className="switch__text">
              <span className="switch__label">Match animations</span>
              <span className="switch__hint muted">Short animations on the scoreboard for fours, sixes and wickets. Off when your device asks for reduced motion.</span>
            </span>
          </label>
          {install.canInstall && (
            <div className="popover__install">
              <button type="button" className="btn btn--secondary" onClick={installApp}>
                <IconDownload size={18} />
                Install app
              </button>
              <span className="switch__hint muted">Adds Krikbuzz Live to your home screen. Scores stay readable offline.</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
