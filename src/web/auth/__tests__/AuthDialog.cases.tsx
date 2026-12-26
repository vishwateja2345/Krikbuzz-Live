import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError } from '../../client/http';
import { AuthDialog, describeAuthError, validateAuthForm, type AuthSubmit } from '../AuthDialog';

afterEach(() => {
  cleanup();
});

function setup(opts: { onSubmit?: AuthSubmit; reason?: string } = {}) {
  const onSubmit = opts.onSubmit ?? vi.fn<AuthSubmit>().mockResolvedValue(undefined);
  const onClose = vi.fn();
  const user = userEvent.setup();
  const utils = render(<AuthDialog reason={opts.reason} onSubmit={onSubmit} onClose={onClose} />);
  return { onSubmit, onClose, user, ...utils };
}

const submitButton = () => {
  const found = screen.getAllByRole('button').find((b) => b.getAttribute('type') === 'submit');
  if (!found) throw new Error('no submit button');
  return found;
};

async function fillCredentials(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText('Email'), 'asha@example.com');
  await user.type(screen.getByLabelText('Password'), 'correct-horse');
}

describe('AuthDialog', () => {
  it('is a labelled modal dialog that focuses the email field', () => {
    setup({ reason: 'Sign in to predict' });
    const dialog = screen.getByRole('dialog', { name: 'Sign in' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.getAttribute('aria-describedby')).toBe(screen.getByText('Sign in to predict').id);
    expect(document.activeElement).toBe(screen.getByLabelText('Email'));
  });

  it('validates before sending and links every error to its field', async () => {
    const { user, onSubmit } = setup();
    await user.click(submitButton());

    const email = screen.getByLabelText('Email');
    const password = screen.getByLabelText('Password');
    expect(onSubmit).not.toHaveBeenCalled();
    expect(email.getAttribute('aria-invalid')).toBe('true');
    expect(document.getElementById(email.getAttribute('aria-describedby') ?? '')?.textContent).toBe('Enter a valid email address');
    expect(document.getElementById(password.getAttribute('aria-describedby') ?? '')?.textContent).toBe('Enter your password');
    expect(document.activeElement).toBe(email);
  });

  it('checks name, email and password length when creating an account, then sends trimmed values', async () => {
    const { user, onSubmit, onClose } = setup();
    await user.click(screen.getByRole('button', { name: 'Create account', pressed: false }));

    await user.click(submitButton());
    expect(screen.getByText('Enter your name (1-50 characters)')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByLabelText('Name'));

    await user.type(screen.getByLabelText('Name'), '  Asha ');
    await user.type(screen.getByLabelText('Email'), 'not-an-email');
    await user.type(screen.getByLabelText('Password'), 'short');
    await user.click(submitButton());
    expect(screen.getByText('Enter a valid email address')).toBeTruthy();
    expect(screen.getByText('Use at least 8 characters')).toBeTruthy();
    expect(onSubmit).not.toHaveBeenCalled();

    await user.clear(screen.getByLabelText('Email'));
    await user.type(screen.getByLabelText('Email'), ' Asha@Example.com ');
    await user.type(screen.getByLabelText('Password'), 'longenough');
    await user.click(submitButton());

    await waitFor(() => expect(onClose).toHaveBeenCalledWith(true));
    expect(onSubmit).toHaveBeenCalledWith('signup', { name: 'Asha', email: 'asha@example.com', password: 'shortlongenough' }, expect.any(AbortSignal));
  });

  it('does not enforce the password length when signing in to an existing account', () => {
    expect(validateAuthForm('login', { name: '', email: 'a@b.co', password: 'abc' })).toEqual({});
    expect(validateAuthForm('signup', { name: 'A', email: 'a@b.co', password: 'abc' })).toEqual({ password: 'Use at least 8 characters' });
    expect(validateAuthForm('signup', { name: 'x'.repeat(51), email: 'a@b.co', password: 'longenough' })).toEqual({
      name: 'Enter your name (1-50 characters)',
    });
  });

  it('maps wrong credentials to a plain message in an alert', async () => {
    const onSubmit = vi.fn<AuthSubmit>().mockRejectedValue(new ApiError(401, 'invalid_credentials', 'Invalid email or password'));
    const { user } = setup({ onSubmit });
    await fillCredentials(user);
    await user.click(submitButton());
    expect((await screen.findByRole('alert')).textContent).toContain('Wrong email or password');
  });

  it('explains a taken email and offers to switch to sign in', async () => {
    const onSubmit = vi.fn<AuthSubmit>().mockRejectedValue(new ApiError(409, 'email_taken', 'Email already registered'));
    const { user } = setup({ onSubmit });
    await user.click(screen.getByRole('button', { name: 'Create account', pressed: false }));
    await user.type(screen.getByLabelText('Name'), 'Asha');
    await fillCredentials(user);
    await user.click(submitButton());

    expect(await screen.findByText('That email already has an account')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Sign in instead' }));
    expect(screen.getByRole('dialog', { name: 'Sign in' })).toBeTruthy();
    expect(screen.queryByText('That email already has an account')).toBeNull();
  });

  it('shows a rate-limit countdown and blocks sending until it ends', async () => {
    const onSubmit = vi.fn<AuthSubmit>().mockRejectedValue(new ApiError(429, 'rate_limited', 'Slow down', { retryAfterSeconds: 1 }));
    const { user } = setup({ onSubmit });
    await fillCredentials(user);
    await user.click(submitButton());

    expect(await screen.findByText('Too many attempts, try again in 1s')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('Too many attempts. Try again in 1 second.');
    expect(submitButton().getAttribute('aria-disabled')).toBe('true');
    await user.click(submitButton());
    expect(onSubmit).toHaveBeenCalledTimes(1);

    await waitFor(() => expect(screen.queryAllByText(/Too many attempts/)).toHaveLength(0), { timeout: 3000 });
    expect(submitButton().getAttribute('aria-disabled')).toBe('false');
  });

  it('turns a network failure into a friendly message', async () => {
    const onSubmit = vi.fn<AuthSubmit>().mockRejectedValue(new ApiError(0, 'network_error', 'Cannot reach the server.'));
    const { user } = setup({ onSubmit });
    await fillCredentials(user);
    await user.click(submitButton());
    expect(await screen.findByText('Cannot reach the server. Check your connection and try again.')).toBeTruthy();
  });

  it('shows a pending state while the request runs, then closes as signed in', async () => {
    let finish: () => void = () => undefined;
    const onSubmit = vi.fn<AuthSubmit>().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const { user, onClose } = setup({ onSubmit });
    await fillCredentials(user);
    await user.click(submitButton());

    expect(submitButton().textContent).toBe('Signing in...');
    expect(submitButton().getAttribute('aria-busy')).toBe('true');
    expect(onClose).not.toHaveBeenCalled();

    finish();
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(true));
  });

  it('keeps Tab and Shift+Tab inside the dialog', async () => {
    const { user } = setup();
    const close = screen.getByRole('button', { name: 'Close' });
    const submit = submitButton();

    submit.focus();
    await user.tab();
    expect(document.activeElement).toBe(close);
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(submit);
  });

  it('closes on Escape, on a backdrop click and on the close button, but not on clicks inside', async () => {
    const { user, onClose } = setup();

    await user.click(screen.getByRole('heading', { name: 'Sign in' }));
    expect(onClose).not.toHaveBeenCalled();

    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenLastCalledWith(false);

    const backdrop = document.querySelector('.auth-backdrop');
    expect(backdrop).toBeTruthy();
    await user.click(backdrop as Element);
    expect(onClose).toHaveBeenCalledTimes(2);

    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it('locks page scrolling and hides the page behind it while open', () => {
    document.body.style.overflow = '';
    const { unmount, container } = setup();
    expect(document.body.style.overflow).toBe('hidden');
    expect(container.hasAttribute('inert')).toBe(true);
    unmount();
    expect(document.body.style.overflow).toBe('');
    expect(container.hasAttribute('inert')).toBe(false);
  });

  it('can reveal and hide the password', async () => {
    const { user } = setup();
    const password = screen.getByLabelText('Password') as HTMLInputElement;
    const toggle = screen.getByRole('button', { name: 'Show password' });
    expect(password.type).toBe('password');
    expect(toggle.getAttribute('aria-pressed')).toBe('false');

    await user.click(toggle);
    expect(password.type).toBe('text');
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
  });

  it('uses the right autocomplete hints for each mode', async () => {
    const { user } = setup();
    expect(screen.getByLabelText('Email').getAttribute('autocomplete')).toBe('email');
    expect(screen.getByLabelText('Password').getAttribute('autocomplete')).toBe('current-password');

    await user.click(screen.getByRole('button', { name: 'Create account', pressed: false }));
    expect(screen.getByLabelText('Password').getAttribute('autocomplete')).toBe('new-password');
    expect(screen.getByLabelText('Name').getAttribute('autocomplete')).toBe('name');
  });
});

describe('describeAuthError', () => {
  it('maps the documented codes', () => {
    expect(describeAuthError(new ApiError(401, 'invalid_credentials', 'x')).message).toBe('Wrong email or password');
    expect(describeAuthError(new ApiError(409, 'email_taken', 'x')).message).toBe('That email already has an account');
    expect(describeAuthError(new ApiError(429, 'rate_limited', 'x', { retryAfterSeconds: 12 }))).toMatchObject({ retryAfterSeconds: 12 });
    expect(describeAuthError(new ApiError(429, 'rate_limited', 'x')).retryAfterSeconds).toBe(30);
    expect(describeAuthError(new ApiError(0, 'network_error', 'x')).message).toContain('Cannot reach the server');
  });

  it('keeps unexpected errors generic and shows the server message for validation errors', () => {
    expect(describeAuthError(new Error('boom')).message).toBe('Something went wrong. Please try again.');
    expect(describeAuthError(new ApiError(500, 'internal', 'stack trace')).message).toBe('The server had a problem. Please try again in a moment.');
    expect(describeAuthError(new ApiError(400, 'validation_error', 'password is too common')).message).toBe('password is too common');
  });
});
