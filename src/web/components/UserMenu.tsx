import { useAuth } from '../auth/context';

/** "Sign in" for guests; the fan's name and "Sign out" once signed in. */
export function UserMenu() {
  const auth = useAuth();
  if (!auth.ready && auth.token) return <span className="skeleton user-menu__loading" aria-hidden="true" />;
  if (!auth.user) {
    return (
      <button type="button" className="btn btn--secondary btn--sm" onClick={() => void auth.openAuth()}>
        Sign in
      </button>
    );
  }
  const { name } = auth.user;
  return (
    <div className="user-menu">
      <span className="user-menu__avatar" aria-hidden="true">
        {name.trim().charAt(0).toUpperCase() || '?'}
      </span>
      <span className="user-menu__name">{name}</span>
      <button type="button" className="btn btn--ghost btn--sm" onClick={() => auth.logout()}>
        Sign out
      </button>
    </div>
  );
}
