// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

type Outcome = 'accepted' | 'dismissed';

const cleanups: Array<() => void> = [];

afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
  vi.restoreAllMocks();
});

/** The hook keeps its state at module level, so every test loads React, Testing Library and the hook afresh. */
async function fresh({ standalone = false } = {}) {
  vi.resetModules();
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn(() => ({ matches: standalone, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
  });
  const rtl = await import('@testing-library/react');
  const { useInstallPrompt } = await import('../useInstallPrompt');
  cleanups.push(rtl.cleanup);
  return { act: rtl.act, renderHook: () => rtl.renderHook(() => useInstallPrompt()) };
}

function installEvent(outcome: Outcome = 'accepted', prompt: () => Promise<void> = vi.fn(() => Promise.resolve())) {
  const event = new Event('beforeinstallprompt', { cancelable: true });
  Object.assign(event, { prompt, userChoice: Promise.resolve({ outcome }) });
  return { event, prompt };
}

describe('useInstallPrompt', () => {
  it('starts with nothing to install', async () => {
    const { renderHook } = await fresh();
    const { result } = renderHook();
    expect(result.current.canInstall).toBe(false);
    expect(result.current.installed).toBe(false);
    await expect(result.current.promptInstall()).resolves.toBe('unavailable');
  });

  it('captures beforeinstallprompt, suppresses the mini-infobar and prompts once', async () => {
    const { act, renderHook } = await fresh();
    const { result } = renderHook();
    const { event, prompt } = installEvent('accepted');

    act(() => {
      window.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(result.current.canInstall).toBe(true);

    let outcome: string | undefined;
    await act(async () => {
      outcome = await result.current.promptInstall();
    });
    expect(outcome).toBe('accepted');
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(result.current.canInstall).toBe(false);

    await expect(result.current.promptInstall()).resolves.toBe('unavailable');
    expect(prompt).toHaveBeenCalledTimes(1);
  });

  it('reports a dismissed prompt', async () => {
    const { act, renderHook } = await fresh();
    const { result } = renderHook();
    act(() => {
      window.dispatchEvent(installEvent('dismissed').event);
    });
    let outcome: string | undefined;
    await act(async () => {
      outcome = await result.current.promptInstall();
    });
    expect(outcome).toBe('dismissed');
  });

  it('keeps an event that fired before any component mounted', async () => {
    const { act, renderHook } = await fresh();
    act(() => {
      window.dispatchEvent(installEvent().event);
    });
    const { result } = renderHook();
    expect(result.current.canInstall).toBe(true);
  });

  it('answers unavailable when the browser refuses to show the prompt', async () => {
    const { act, renderHook } = await fresh();
    const { result } = renderHook();
    const refused = () => Promise.reject(new Error('needs a user gesture'));
    act(() => {
      window.dispatchEvent(installEvent('accepted', refused).event);
    });
    let outcome: string | undefined;
    await act(async () => {
      outcome = await result.current.promptInstall();
    });
    expect(outcome).toBe('unavailable');
  });

  it('flags the app as installed on appinstalled', async () => {
    const { act, renderHook } = await fresh();
    const { result } = renderHook();
    act(() => {
      window.dispatchEvent(installEvent().event);
    });
    expect(result.current.canInstall).toBe(true);

    act(() => {
      window.dispatchEvent(new Event('appinstalled'));
    });
    expect(result.current.installed).toBe(true);
    expect(result.current.canInstall).toBe(false);
  });

  it('treats display-mode: standalone as installed and offers no install button', async () => {
    const { act, renderHook } = await fresh({ standalone: true });
    const { result } = renderHook();
    expect(result.current.installed).toBe(true);
    act(() => {
      window.dispatchEvent(installEvent().event);
    });
    expect(result.current.canInstall).toBe(false);
  });
});
