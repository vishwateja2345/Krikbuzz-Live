// @vitest-environment jsdom
import { createElement as h, type ReactElement } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UserDTO } from '../../../shared/types';
import { AuthContext, type AuthApi } from '../../auth/context';
import { formatClock } from '../../lib/format';
import type { ConnectionState } from '../../live/context';
import { ConnectionBadge } from '../ConnectionBadge';
import { Header } from '../Header';
import { SettingsMenu } from '../SettingsMenu';
import { StaleBanner } from '../StaleBanner';
import { UserMenu } from '../UserMenu';

// The real button needs the live context and the push APIs; it has its own tests.
vi.mock('../../features/notify/NotifyButton', () => ({ default: () => null }));
// The install prompt is a browser event kept at module level; the menu only needs its state.
const install = vi.hoisted(() => ({ canInstall: false, installed: false, promptInstall: (() => Promise.resolve('accepted')) as () => Promise<string> }));
vi.mock('../../pwa/useInstallPrompt', () => ({ useInstallPrompt: () => install }));
const user: UserDTO = { id: 'u1', email: 'asha@example.com', name: 'Asha Rao', role: 'fan', createdAt: '2026-12-01T00:00:00Z' };

function auth(over: Partial<AuthApi> = {}): AuthApi {
  return {
    user: null,
    token: null,
    ready: true,
    login: async () => user,
    signup: async () => user,
    logout: vi.fn(),
    openAuth: vi.fn(async () => true),
    ...over,
  };
}

const withAuth = (value: AuthApi, child: ReactElement) => h(AuthContext.Provider, { value }, child);

beforeEach(() => {
  localStorage.clear();
  install.canInstall = false;
  install.promptInstall = vi.fn(() => Promise.resolve('accepted'));
});
afterEach(cleanup);

describe('ConnectionBadge', () => {
  it.each<[ConnectionState, string]>([
    ['live', 'Live'],
    ['reconnecting', 'Reconnecting...'],
    ['connecting', 'Connecting...'],
    ['offline', 'Offline'],
  ])('says %s in words and carries an icon', (state, text) => {
    const { container } = render(h(ConnectionBadge, { state }));
    const badge = screen.getByRole('status');
    expect(badge.textContent).toBe(text);
    expect(badge.className).toContain(`conn--${state}`);
    expect(container.querySelector('svg[aria-hidden="true"]')).toBeTruthy();
  });

  it('uses a different icon shape for each state, so colour is never the only signal', () => {
    const shapes = (['live', 'reconnecting', 'offline'] as const).map((state) => {
      const { container, unmount } = render(h(ConnectionBadge, { state }));
      const d = Array.from(container.querySelectorAll('svg path')).map((p) => p.getAttribute('d')).join('|');
      unmount();
      return d;
    });
    expect(new Set(shapes).size).toBe(3);
  });
});

describe('Header', () => {
  it('shows the wordmark, connection, viewers, settings and a sign-in button', () => {
    render(withAuth(auth(), h(Header, { connection: 'live', viewers: 1284 })));
    expect(screen.getByRole('banner')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Krikbuzz Live');
    expect(screen.getByRole('status').textContent).toBe('Live');
    expect(screen.getByText('1,284')).toBeTruthy();
    expect(screen.getByText(/watching/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Settings' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy();
  });

  it('hides the viewer count until someone is watching', () => {
    render(withAuth(auth(), h(Header, { connection: 'live', viewers: 0 })));
    expect(screen.queryByText(/watching/)).toBeNull();
  });
});

describe('UserMenu', () => {
  it('opens the auth dialog from "Sign in"', async () => {
    const api = auth();
    render(withAuth(api, h(UserMenu)));
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(api.openAuth).toHaveBeenCalledTimes(1);
  });

  it('shows the fan name and signs out', async () => {
    const api = auth({ user });
    render(withAuth(api, h(UserMenu)));
    expect(screen.getByText('Asha Rao')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(api.logout).toHaveBeenCalledTimes(1);
  });

  it('holds its place while a stored token is being checked', () => {
    const { container } = render(withAuth(auth({ ready: false, token: 'abc' }), h(UserMenu)));
    expect(container.querySelector('.user-menu__loading')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('SettingsMenu', () => {
  it('toggles "Announce every ball to screen readers" and remembers it', async () => {
    const user = userEvent.setup();
    render(h(SettingsMenu));
    const button = screen.getByRole('button', { name: 'Settings' });
    expect(button.getAttribute('aria-expanded')).toBe('false');
    await user.click(button);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('dialog', { name: 'Settings' })).toBeTruthy();
    const toggle = screen.getByRole('switch', { name: /announce every ball to screen readers/i }) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    expect(document.activeElement).toBe(toggle);
    await user.click(toggle);
    expect(toggle.checked).toBe(true);
    expect(localStorage.getItem('kb.announceEveryBall')).toBe('1');
    await user.click(toggle);
    expect(localStorage.getItem('kb.announceEveryBall')).toBe('0');
  });

  it('starts from the saved value', async () => {
    localStorage.setItem('kb.announceEveryBall', '1');
    render(h(SettingsMenu));
    await userEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect((screen.getByRole('switch', { name: /announce every ball/i }) as HTMLInputElement).checked).toBe(true);
  });

  it('toggles "Match animations" (on by default) and remembers it', async () => {
    const user = userEvent.setup();
    render(h(SettingsMenu));
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    const toggle = screen.getByRole('switch', { name: /match animations/i }) as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    await user.click(toggle);
    expect(toggle.checked).toBe(false);
    expect(localStorage.getItem('kb.matchAnimations')).toBe('0');
  });

  it('closes on Escape and gives focus back to the button', async () => {
    const user = userEvent.setup();
    render(h(SettingsMenu));
    const button = screen.getByRole('button', { name: 'Settings' });
    await user.click(button);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it('closes when clicking elsewhere', async () => {
    const user = userEvent.setup();
    render(h('div', null, h(SettingsMenu), h('p', null, 'elsewhere')));
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    await user.click(screen.getByText('elsewhere'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('has no install button while the browser does not offer installation', async () => {
    const { container } = render(h(SettingsMenu));
    expect(container.querySelector('.popover__dot')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect(screen.queryByRole('button', { name: 'Install app' })).toBeNull();
  });

  it('offers "Install app" when the browser allows it, then closes the menu and keeps focus on the settings button', async () => {
    const user = userEvent.setup();
    install.canInstall = true;
    const { container } = render(h(SettingsMenu));
    expect(container.querySelector('.popover__dot')).toBeTruthy();
    const settings = screen.getByRole('button', { name: 'Settings' });
    await user.click(settings);
    await user.click(screen.getByRole('button', { name: 'Install app' }));
    expect(install.promptInstall).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(settings);
  });
});

describe('StaleBanner', () => {
  const saved = new Date(2026, 11, 26, 19, 42).getTime();

  it('says the scorecard is a saved copy while offline', () => {
    render(h(StaleBanner, { stale: true, updatedAt: saved, connection: 'offline' }));
    expect(screen.getByRole('status').textContent).toBe(`Offline - showing the scorecard saved at ${formatClock(saved)}`);
  });

  it('says reconnecting while the socket retries', () => {
    render(h(StaleBanner, { stale: true, updatedAt: saved, connection: 'reconnecting' }));
    expect(screen.getByRole('status').textContent).toContain('Reconnecting - showing the scorecard saved at');
  });

  it('stays out of the way for fresh data or a healthy connection', () => {
    const { container, rerender } = render(h(StaleBanner, { stale: false, updatedAt: saved, connection: 'offline' }));
    expect(container.textContent).toBe('');
    rerender(h(StaleBanner, { stale: true, updatedAt: saved, connection: 'live' }));
    expect(container.textContent).toBe('');
    rerender(h(StaleBanner, { stale: true, updatedAt: saved, connection: 'connecting' }));
    expect(container.textContent).toBe('');
    rerender(h(StaleBanner, { stale: true, updatedAt: null, connection: 'offline' }));
    expect(container.textContent).toBe('');
  });
});
