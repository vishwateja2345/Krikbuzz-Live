export function ErrorState({ message, onRetry }: { message: string; onRetry(): void }) {
  return (
    <div className="error-box" role="alert">
      <p className="error-box__title">Could not load the match</p>
      <p className="error-box__text">{message}</p>
      <button type="button" className="btn btn--secondary error-box__retry" onClick={onRetry}>
        Retry
      </button>
    </div>
  );
}
