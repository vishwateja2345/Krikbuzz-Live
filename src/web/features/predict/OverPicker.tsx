import { useEffect, useId, useRef, type ReactNode } from 'react';
import type { Bucket, PredictionDTO, PredictionWindow } from '../../../shared/types';
import { BUCKETS } from '../../../shared/cricket';
import { CheckIcon } from '../shared/icons';
import { BUCKET_HINT, BUCKET_LABEL, sameSlot, slotKey } from './predictModel';

interface OverPickerProps {
  slots: PredictionWindow[];
  target: PredictionWindow;
  pickFor(slot: PredictionWindow): PredictionDTO | null;
  onTarget(slot: PredictionWindow): void;
  bucket: Bucket | null;
  onBucket(bucket: Bucket): void;
  onLockIn(): void;
  submitting: boolean;
  signedIn: boolean;
  /** Runs per over so far this innings, shown as a nudge when the target is in the current innings. */
  runRate: number | null;
  /** Countdown to the lock, rendered between the prompt and the choices. */
  countdown: ReactNode;
}

export function OverPicker(props: OverPickerProps) {
  const { slots, target, pickFor, onTarget, bucket, onBucket, onLockIn, submitting, signedIn, runRate, countdown } = props;
  const promptId = useId();
  const lockedRef = useRef<HTMLDivElement>(null);
  const pick = pickFor(target);

  // The lock-in button disappears once the pick is saved: keep keyboard users in place instead of dropping focus to the page.
  const previous = useRef({ key: slotKey(target), has: pick !== null });
  useEffect(() => {
    const key = slotKey(target);
    const has = pick !== null;
    const focusLost = !document.activeElement || document.activeElement === document.body;
    if (previous.current.key === key && !previous.current.has && has && focusLost) lockedRef.current?.focus();
    previous.current = { key, has };
  });

  return (
    <div className="predict__picker">
      {slots.length > 1 ? (
        <div className="segmented predict__slots" role="group" aria-label="Choose which over to predict">
          {slots.map((slot) => {
            const saved = pickFor(slot);
            return (
              <button
                key={slotKey(slot)}
                type="button"
                className="segmented__btn predict__slot"
                aria-pressed={sameSlot(slot, target)}
                onClick={() => onTarget(slot)}
              >
                <span>{`Over ${slot.over + 1}`}</span>
                {saved ? (
                  <span className="predict__slot-pick num">
                    <span className="sr-only">predicted </span>
                    {saved.bucket}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}
      <h3 id={promptId} className="predict__prompt">{`Predict the runs in Over ${target.over + 1}`}</h3>
      {countdown}
      {pick ? (
        <div ref={lockedRef} className="predict__locked" role="status" tabIndex={-1}>
          <CheckIcon size={20} />
          <div>
            <p className="predict__locked-text">{`Locked in: ${pick.bucket}`}</p>
            <p className="muted predict__locked-note">One pick per over. It is scored when the over ends.</p>
          </div>
        </div>
      ) : (
        <>
          <div className="segmented predict__buckets" role="group" aria-labelledby={promptId}>
            {BUCKETS.map((b) => (
              <button key={b} type="button" className="segmented__btn predict__bucket" aria-pressed={bucket === b} onClick={() => onBucket(b)}>
                <span className="predict__bucket-label num">{BUCKET_LABEL[b]}</span>
                <span className="predict__bucket-hint">{BUCKET_HINT[b]}</span>
              </button>
            ))}
          </div>
          {runRate ? <p className="muted predict__rate">{`This innings is scoring ${runRate.toFixed(1)} runs an over so far.`}</p> : null}
          <button type="button" className="btn btn--primary predict__submit" aria-disabled={submitting} onClick={onLockIn}>
            {submitting ? 'Locking in...' : bucket ? `Lock in ${bucket}` : 'Lock in'}
          </button>
          {!signedIn ? <p className="muted predict__rate">You will be asked to sign in before your pick is saved.</p> : null}
        </>
      )}
    </div>
  );
}
