import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { getToken, setToken } from '../../client/http';
import { makeUser, mockFetch } from '../../features/shared/__tests__/testkit';
import { AuthProvider } from '../AuthProvider';
import { useAuth } from '../context';

afterEach(() => {
  cleanup();
  setToken(null);
  vi.unstubAllGlobals();
});

function Probe() {
  const auth = useAuth();
  const [result, setResult] = useState('');
  return (
    <div>
      <p data-testid="state">{!auth.ready ? 'checking' : auth.user ? `user:${auth.user.name}` : 'anon'}</p>
      <p data-testid="result">{result}</p>
      <button type="button" onClick={() => void auth.openAuth('Sign in to predict').then((ok) => setResult(String(ok)))}>
        Open
      </button>
      <button type="button" onClick={auth.logout}>
        Sign out
      </button>
    </div>
  );
}

const mount = () =>
  render(
    <AuthProvider>
      <Probe />
    </AuthProvider>,
  );

const state = () => screen.getByTestId('state').textContent;

describe('AuthProvider', () => {
  it('is ready straight away when there is no stored token', () => {
    const net = mockFetch();
    mount();
    expect(state()).toBe('anon');
    expect(net.requests).toHaveLength(0);
  });

  it('loads the fan behind a stored token and sends it as a bearer token', async () => {
    setToken('stored-token');
    const net = mockFetch({ 'GET /api/auth/me': { body: { user: makeUser() } } });
    mount();
    expect(state()).toBe('checking');
    await waitFor(() => expect(state()).toBe('user:Asha'));
    expect(net.requests[0]?.headers.Authorization).toBe('Bearer stored-token');
  });

  it('clears a token the server rejects', async () => {
    setToken('expired');
    mockFetch({ 'GET /api/auth/me': { status: 401, body: { error: 'unauthorized', message: 'Authentication required' } } });
    mount();
    await waitFor(() => expect(state()).toBe('anon'));
    expect(getToken()).toBeNull();
  });

  it('keeps the token when the server cannot be reached', async () => {
    setToken('offline-token');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    mount();
    await waitFor(() => expect(state()).toBe('anon'));
    expect(getToken()).toBe('offline-token');
  });

  it('opens the dialog, signs in, resolves openAuth with true and returns focus to the opener', async () => {
    const user = userEvent.setup();
    const net = mockFetch({ 'POST /api/auth/login': { status: 200, body: { token: 'fresh', user: makeUser() } } });
    mount();

    const opener = screen.getByRole('button', { name: 'Open' });
    await user.click(opener);
    expect(screen.getByRole('dialog', { name: 'Sign in' })).toBeTruthy();
    expect(screen.getByText('Sign in to predict')).toBeTruthy();

    await user.type(screen.getByLabelText('Email'), 'Asha@Example.com');
    await user.type(screen.getByLabelText('Password'), 'correct-horse');
    await user.click(screen.getAllByRole('button', { name: 'Sign in' }).find((b) => b.getAttribute('type') === 'submit') as HTMLElement);

    await waitFor(() => expect(screen.getByTestId('result').textContent).toBe('true'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(state()).toBe('user:Asha');
    expect(getToken()).toBe('fresh');
    expect(net.requests[0]?.body).toEqual({ email: 'asha@example.com', password: 'correct-horse' });
    expect(net.requests[0]?.headers.Authorization).toBeUndefined();
    expect(document.activeElement).toBe(opener);
  });

  it('creates an account with name, email and password', async () => {
    const user = userEvent.setup();
    const net = mockFetch({ 'POST /api/auth/signup': { status: 201, body: { token: 'new-token', user: makeUser({ name: 'Ravi' }) } } });
    mount();

    await user.click(screen.getByRole('button', { name: 'Open' }));
    await user.click(screen.getByRole('button', { name: 'Create account', pressed: false }));
    await user.type(screen.getByLabelText('Name'), 'Ravi');
    await user.type(screen.getByLabelText('Email'), 'ravi@example.com');
    await user.type(screen.getByLabelText('Password'), 'longenough1');
    await user.click(screen.getAllByRole('button', { name: 'Create account' }).find((b) => b.getAttribute('type') === 'submit') as HTMLElement);

    await waitFor(() => expect(state()).toBe('user:Ravi'));
    expect(net.requests[0]?.body).toEqual({ name: 'Ravi', email: 'ravi@example.com', password: 'longenough1' });
    expect(getToken()).toBe('new-token');
  });

  it('resolves openAuth with false when the dialog is dismissed and gives the opener its focus back', async () => {
    const user = userEvent.setup();
    const net = mockFetch();
    mount();

    const opener = screen.getByRole('button', { name: 'Open' });
    await user.click(opener);
    await user.keyboard('{Escape}');

    await waitFor(() => expect(screen.getByTestId('result').textContent).toBe('false'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(opener);
    expect(net.requests).toHaveLength(0);
  });

  it('signs out by clearing the token and the fan', async () => {
    const user = userEvent.setup();
    setToken('stored-token');
    mockFetch({ 'GET /api/auth/me': { body: { user: makeUser() } } });
    mount();
    await waitFor(() => expect(state()).toBe('user:Asha'));

    await user.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(state()).toBe('anon');
    expect(getToken()).toBeNull();
  });

  it('does not open a dialog when the fan is already signed in', async () => {
    const user = userEvent.setup();
    setToken('stored-token');
    mockFetch({ 'GET /api/auth/me': { body: { user: makeUser() } } });
    mount();
    await waitFor(() => expect(state()).toBe('user:Asha'));

    await user.click(screen.getByRole('button', { name: 'Open' }));
    await waitFor(() => expect(screen.getByTestId('result').textContent).toBe('true'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
