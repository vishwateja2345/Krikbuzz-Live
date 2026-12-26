import './panel.css';

/** Visually hidden polite live region: set `message` to announce it to screen readers. */
export function LiveRegion({ message }: { message: string }) {
  return (
    <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
      {message}
    </div>
  );
}

export function PanelLoading({ rows = 3, label = 'Loading' }: { rows?: number; label?: string }) {
  return (
    <div className="panel-skeleton" role="status" aria-busy="true">
      <span className="sr-only">{label}...</span>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="skeleton panel-skeleton__row" aria-hidden="true" />
      ))}
    </div>
  );
}

export function PanelError({ message, onRetry }: { message: string; onRetry(): void }) {
  return (
    <div className="error-box panel-error" role="alert">
      <p className="panel-error__text">{message}</p>
      <button type="button" className="btn btn--secondary btn--sm error-box__retry" onClick={onRetry}>
        Try again
      </button>
    </div>
  );
}

export function PanelEmpty({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="empty panel-empty">
      <p className="panel-empty__title">{title}</p>
      {hint ? <p className="muted panel-empty__hint">{hint}</p> : null}
    </div>
  );
}
