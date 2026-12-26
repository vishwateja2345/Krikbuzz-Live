import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { ApiError } from '../client/http';
import { CloseIcon, EyeIcon, EyeOffIcon } from '../features/shared/icons';
import { LiveRegion } from '../features/shared/PanelStates';
import { useCountdownSeconds } from '../features/shared/useCountdown';
import './auth.css';

export type AuthMode = 'login' | 'signup';
export interface AuthValues {
  name: string;
  email: string;
  password: string;
}
export type FieldName = keyof AuthValues;
export type FieldErrors = Partial<Record<FieldName, string>>;
/** Sends the credentials; rejects with ApiError. `signal` aborts when the dialog is dismissed mid-request. */
export type AuthSubmit = (mode: AuthMode, values: AuthValues, signal: AbortSignal) => Promise<unknown>;

const FIELD_ORDER: FieldName[] = ['name', 'email', 'password'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LOGIN_NAME_RE = /^[^\s@]+$/;
const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function validateField(mode: AuthMode, field: FieldName, value: string): string | null {
  switch (field) {
    case 'name': {
      const n = value.trim().length;
      return mode === 'signup' && (n < 1 || n > 50) ? 'Enter your name (1-50 characters)' : null;
    }
    case 'email':
      // The admin account may have a plain login name; new accounts always need an address.
      if (mode === 'login' && LOGIN_NAME_RE.test(value.trim())) return null;
      return EMAIL_RE.test(value.trim()) ? null : 'Enter a valid email address';
    case 'password':
      // Only sign-up enforces the length: an existing account may predate the rule.
      if (mode === 'login') return value.length === 0 ? 'Enter your password' : null;
      if (value.length < 8) return 'Use at least 8 characters';
      return value.length > 128 ? 'Use at most 128 characters' : null;
  }
}

export function validateAuthForm(mode: AuthMode, values: AuthValues): FieldErrors {
  const errors: FieldErrors = {};
  for (const field of FIELD_ORDER) {
    const message = validateField(mode, field, values[field]);
    if (message) errors[field] = message;
  }
  return errors;
}

export interface AuthFailure {
  message: string;
  code: string;
  /** Set for 429: the dialog shows a live countdown instead of `message`. */
  retryAfterSeconds: number | null;
}

export function describeAuthError(err: unknown): AuthFailure {
  if (!(err instanceof ApiError)) return { code: 'unknown', message: 'Something went wrong. Please try again.', retryAfterSeconds: null };
  const known = (message: string): AuthFailure => ({ code: err.code, message, retryAfterSeconds: null });
  if (err.status === 429) return { code: err.code, message: 'Too many attempts', retryAfterSeconds: err.retryAfterSeconds ?? 30 };
  switch (err.code) {
    case 'invalid_credentials':
      return known('Wrong email or password');
    case 'email_taken':
      return known('That email already has an account');
    case 'name_blocked':
      return known('That name is not allowed. Please choose a different one.');
    case 'network_error':
      return known('Cannot reach the server. Check your connection and try again.');
  }
  if (err.status >= 500) return known('The server had a problem. Please try again in a moment.');
  return known(err.message || 'Something went wrong. Please try again.');
}

function focusables(root: HTMLElement | null): HTMLElement[] {
  if (!root) return [];
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => !el.hasAttribute('hidden') && el.getAttribute('aria-hidden') !== 'true');
}

function withField(errors: FieldErrors, field: FieldName, message: string | null): FieldErrors {
  const next = { ...errors };
  if (message) next[field] = message;
  else delete next[field];
  return next;
}

function Field(props: { id: string; label: string; error?: string; hint?: string; children: ReactNode }) {
  const { id, label, error, hint, children } = props;
  return (
    <div className="field">
      <label className="field__label" htmlFor={id}>
        {label}
      </label>
      {children}
      {error ? (
        <p id={`${id}-error`} className="field__error">
          {error}
        </p>
      ) : hint ? (
        <p id={`${id}-hint`} className="field__hint">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

interface AuthDialogProps {
  /** Why the fan is being asked to sign in ("Sign in to predict"). */
  reason?: string;
  onSubmit: AuthSubmit;
  /** `signedIn` is true after a successful submit, false when the dialog is dismissed. */
  onClose(signedIn: boolean): void;
}

export function AuthDialog({ reason, onSubmit, onClose }: AuthDialogProps) {
  const uid = useId();
  const titleId = `${uid}-title`;
  const reasonId = `${uid}-reason`;
  const [mode, setMode] = useState<AuthMode>('login');
  const [values, setValues] = useState<AuthValues>({ name: '', email: '', password: '' });
  const [errors, setErrors] = useState<FieldErrors>({});
  const [failure, setFailure] = useState<AuthFailure | null>(null);
  const [retryUntil, setRetryUntil] = useState<number | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const [pending, setPending] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  // Read during the first render: the background goes inert in an effect, which would blur the opener.
  const [opener] = useState(() => (document.activeElement instanceof HTMLElement ? document.activeElement : null));
  const backdropRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const fieldRefs = useRef<Partial<Record<FieldName, HTMLInputElement | null>>>({});
  const abortRef = useRef<AbortController | null>(null);
  const pressedBackdrop = useRef(false);
  const wait = useCountdownSeconds(retryUntil);

  const dismiss = () => {
    abortRef.current?.abort();
    onClose(false);
  };
  const dismissRef = useRef(dismiss);
  useEffect(() => {
    dismissRef.current = dismiss;
  });

  // Declared before the focus-restore effect so the background is interactive again when focus returns.
  useEffect(() => {
    const { body } = document;
    const saved = { overflow: body.style.overflow, paddingRight: body.style.paddingRight };
    const scrollbar = window.innerWidth - document.documentElement.clientWidth;
    body.style.overflow = 'hidden';
    if (scrollbar > 0) body.style.paddingRight = `${scrollbar}px`;
    const background = [...body.children].filter((el) => el !== backdropRef.current && !el.hasAttribute('inert'));
    for (const el of background) el.setAttribute('inert', '');

    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      dismissRef.current();
    };
    const onFocusIn = (e: FocusEvent) => {
      const dialog = dialogRef.current;
      if (dialog && e.target instanceof Node && !dialog.contains(e.target)) focusables(dialog)[0]?.focus();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('focusin', onFocusIn);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('focusin', onFocusIn);
      for (const el of background) el.removeAttribute('inert');
      body.style.overflow = saved.overflow;
      body.style.paddingRight = saved.paddingRight;
    };
  }, []);

  useEffect(() => {
    fieldRefs.current.email?.focus();
    return () => {
      // Signing in can remove the opener (the "Sign in" button becomes the fan's name): fall back to the main region.
      const target = opener?.isConnected ? opener : document.getElementById('main');
      target?.focus();
    };
  }, [opener]);

  useEffect(() => {
    if (retryUntil !== null && wait === 0) {
      setRetryUntil(null);
      setFailure(null);
      setAnnouncement('You can try again now.');
    }
  }, [retryUntil, wait]);

  useEffect(() => () => abortRef.current?.abort(), []);

  const setField = (field: FieldName, value: string) => {
    setValues((v) => ({ ...v, [field]: value }));
    if (errors[field]) setErrors((e) => withField(e, field, validateField(mode, field, value)));
  };

  const blurField = (field: FieldName) => {
    if (values[field] !== '') setErrors((e) => withField(e, field, validateField(mode, field, values[field])));
  };

  const switchMode = (next: AuthMode) => {
    if (next === mode) return;
    setMode(next);
    setErrors({});
    setFailure(null);
    setRetryUntil(null);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (pending || wait > 0) return;
    const found = validateAuthForm(mode, values);
    setErrors(found);
    const firstInvalid = FIELD_ORDER.find((f) => found[f]);
    if (firstInvalid) {
      fieldRefs.current[firstInvalid]?.focus();
      return;
    }
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setFailure(null);
    setAnnouncement('');
    setPending(true);
    try {
      await onSubmit(mode, { name: values.name.trim(), email: values.email.trim().toLowerCase(), password: values.password }, ctrl.signal);
      if (!ctrl.signal.aborted) onClose(true);
    } catch (err) {
      if (ctrl.signal.aborted) return;
      const next = describeAuthError(err);
      setFailure(next);
      if (next.retryAfterSeconds !== null) setRetryUntil(Date.now() + next.retryAfterSeconds * 1000);
    } finally {
      if (!ctrl.signal.aborted) setPending(false);
    }
  };

  const trapTab = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Tab') return;
    const nodes = focusables(dialogRef.current);
    const first = nodes[0];
    const last = nodes[nodes.length - 1];
    if (!first || !last) return;
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === dialogRef.current)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const describedBy = (field: FieldName, hasHint = false) => (errors[field] ? `${uid}-${field}-error` : hasHint ? `${uid}-${field}-hint` : undefined);
  const busy = pending || wait > 0;
  const login = mode === 'login';

  return createPortal(
    <div
      ref={backdropRef}
      className="auth-backdrop"
      onMouseDown={(e) => {
        pressedBackdrop.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (pressedBackdrop.current && e.target === e.currentTarget) dismiss();
        pressedBackdrop.current = false;
      }}
    >
      <div
        ref={dialogRef}
        className="auth-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={reason ? reasonId : undefined}
        tabIndex={-1}
        onKeyDown={trapTab}
      >
        <div className="auth-dialog__head">
          <h2 id={titleId} className="auth-dialog__title">
            {login ? 'Sign in' : 'Create your account'}
          </h2>
          <button type="button" className="btn btn--ghost btn--sm auth-dialog__close" aria-label="Close" onClick={dismiss}>
            <CloseIcon />
          </button>
        </div>
        {reason ? (
          <p id={reasonId} className="auth-dialog__reason">
            {reason}
          </p>
        ) : null}
        <div className="segmented auth-dialog__modes" role="group" aria-label="Sign in or create an account">
          <button type="button" className="segmented__btn" aria-pressed={login} onClick={() => switchMode('login')}>
            Sign in
          </button>
          <button type="button" className="segmented__btn" aria-pressed={!login} onClick={() => switchMode('signup')}>
            Create account
          </button>
        </div>
        <form className="auth-form" noValidate onSubmit={submit}>
          {!login ? (
            <Field id={`${uid}-name`} label="Name" error={errors.name}>
              <input
                id={`${uid}-name`}
                ref={(el) => {
                  fieldRefs.current.name = el;
                }}
                className="input"
                type="text"
                name="name"
                autoComplete="name"
                maxLength={50}
                value={values.name}
                aria-required="true"
                aria-invalid={errors.name ? true : undefined}
                aria-describedby={describedBy('name')}
                onChange={(e) => setField('name', e.target.value)}
                onBlur={() => blurField('name')}
              />
            </Field>
          ) : null}
          <Field id={`${uid}-email`} label="Email" error={errors.email}>
            <input
              id={`${uid}-email`}
              ref={(el) => {
                fieldRefs.current.email = el;
              }}
              className="input"
              type="email"
              name="email"
              autoComplete="email"
              inputMode="email"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              maxLength={254}
              value={values.email}
              aria-required="true"
              aria-invalid={errors.email ? true : undefined}
              aria-describedby={describedBy('email')}
              onChange={(e) => setField('email', e.target.value)}
              onBlur={() => blurField('email')}
            />
          </Field>
          <Field id={`${uid}-password`} label="Password" error={errors.password} hint={login ? undefined : 'At least 8 characters'}>
            <div className="auth-password">
              <input
                id={`${uid}-password`}
                ref={(el) => {
                  fieldRefs.current.password = el;
                }}
                className="input"
                type={showPassword ? 'text' : 'password'}
                name="password"
                autoComplete={login ? 'current-password' : 'new-password'}
                maxLength={128}
                value={values.password}
                aria-required="true"
                aria-invalid={errors.password ? true : undefined}
                aria-describedby={describedBy('password', !login)}
                onChange={(e) => setField('password', e.target.value)}
                onBlur={() => blurField('password')}
              />
              <button
                type="button"
                className="btn btn--ghost btn--sm auth-password__toggle"
                aria-label="Show password"
                aria-pressed={showPassword}
                onClick={() => setShowPassword((s) => !s)}
              >
                {showPassword ? <EyeOffIcon /> : <EyeIcon />}
              </button>
            </div>
          </Field>
          {failure && failure.retryAfterSeconds !== null ? (
            // Screen readers get one static sentence; the visible countdown is hidden from them so it is not read every second.
            <div className="error-box auth-form__error" role="alert">
              <p className="auth-form__error-text" aria-hidden="true">{`Too many attempts, try again in ${wait}s`}</p>
              <p className="sr-only">{`Too many attempts. Try again in ${failure.retryAfterSeconds} second${failure.retryAfterSeconds === 1 ? '' : 's'}.`}</p>
            </div>
          ) : failure ? (
            <div className="error-box auth-form__error" role="alert">
              <p className="auth-form__error-text">{failure.message}</p>
              {failure.code === 'email_taken' ? (
                <button type="button" className="btn btn--secondary btn--sm" onClick={() => switchMode('login')}>
                  Sign in instead
                </button>
              ) : null}
            </div>
          ) : null}
          <button type="submit" className="btn btn--primary auth-form__submit" aria-disabled={busy} aria-busy={pending}>
            {pending ? (login ? 'Signing in...' : 'Creating account...') : login ? 'Sign in' : 'Create account'}
          </button>
        </form>
        <LiveRegion message={announcement} />
      </div>
    </div>,
    document.body,
  );
}
