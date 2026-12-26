import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ChatMessageDTO } from '../../../../shared/types';
import { makeUser, mockFetch, renderApp } from '../../shared/__tests__/testkit';
import { toasts } from '../../../state/toasts';
import ChatPanel from '../ChatPanel';

const GET_CHAT = 'GET /api/matches/demo/chat';
const POST_CHAT = 'POST /api/matches/demo/chat';

const msg = (id: number, userId: string, name: string, text: string): ChatMessageDTO => ({
  id,
  matchId: 'demo',
  userId,
  name,
  text,
  ts: Date.now() - 60_000,
});

const HISTORY = [msg(1, 'u2', 'Karan', 'What a start'), msg(2, 'u3', 'Isha', 'Six!')];
const fan = makeUser({ id: 'u1', name: 'Asha' });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const textbox = () => screen.getByLabelText('Message') as HTMLTextAreaElement;
const sendButton = () => screen.getByRole('button', { name: 'Send' });
const items = () => within(screen.getByRole('log')).queryAllByRole('listitem');

describe('ChatPanel', () => {
  it('shows the last messages in a polite log region', async () => {
    const net = mockFetch({ [GET_CHAT]: { body: { messages: HISTORY } } });
    renderApp(<ChatPanel />, { auth: { user: fan } });

    expect(screen.getByRole('heading', { name: 'Fan chat', level: 2 })).toBeTruthy();
    expect(document.querySelector('[aria-busy="true"]')).toBeTruthy();

    const log = await screen.findByRole('log');
    expect(log.getAttribute('aria-live')).toBe('polite');
    expect(log.getAttribute('aria-relevant')).toBe('additions');
    expect(items().map((li) => li.textContent)).toEqual([expect.stringContaining('What a start'), expect.stringContaining('Six!')]);
    expect(net.requests[0]?.query).toBe('?limit=50');
    expect(screen.getByText('Chat is checked by AI moderation')).toBeTruthy();
  });

  it('labels the fan own messages as "You"', async () => {
    mockFetch({ [GET_CHAT]: { body: { messages: [msg(1, 'u1', 'Asha', 'Mine'), msg(2, 'u3', 'Isha', 'Theirs')] } } });
    renderApp(<ChatPanel />, { auth: { user: fan } });
    await screen.findByRole('log');

    const [mine, theirs] = items();
    expect(within(mine!).getByText('You')).toBeTruthy();
    expect(mine!.className).toContain('chat__msg--mine');
    expect(within(theirs!).getByText('Isha')).toBeTruthy();
    expect(theirs!.className).not.toContain('chat__msg--mine');
  });

  it('adds live messages and never lists a message id twice', async () => {
    mockFetch({ [GET_CHAT]: { body: { messages: HISTORY } } });
    const { live } = renderApp(<ChatPanel />);
    await screen.findByRole('log');

    act(() => live.emit({ type: 'chat', matchId: 'demo', message: HISTORY[1]! }));
    expect(items()).toHaveLength(2);

    act(() => live.emit({ type: 'chat', matchId: 'demo', message: msg(3, 'u4', 'Ravi', 'Wicket') }));
    act(() => live.emit({ type: 'chat', matchId: 'demo', message: msg(3, 'u4', 'Ravi', 'Wicket') }));
    expect(items()).toHaveLength(3);
    expect(items()[2]?.textContent).toContain('Wicket');
  });

  it('asks signed-out visitors to sign in instead of showing the composer', async () => {
    const user = userEvent.setup();
    mockFetch({ [GET_CHAT]: { body: { messages: [] } } });
    const openAuth = vi.fn(async () => false);
    renderApp(<ChatPanel />, { auth: { openAuth } });
    await screen.findByRole('log');

    expect(screen.queryByLabelText('Message')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Sign in to chat' }));
    expect(openAuth).toHaveBeenCalledWith('Sign in to chat');
  });

  it('sends on Enter, clears the box and shows the confirmed message once even when the socket repeats it', async () => {
    const user = userEvent.setup();
    const saved = msg(5, 'u1', 'Asha', 'Great shot');
    const net = mockFetch({ [GET_CHAT]: { body: { messages: HISTORY } }, [POST_CHAT]: { status: 201, body: { message: saved, moderation: { checkedBy: 'rules', llmChecked: false } } } });
    const { live } = renderApp(<ChatPanel />, { auth: { user: fan } });
    await screen.findByRole('log');

    await user.type(textbox(), 'Great shot{Enter}');

    await waitFor(() => expect(items()).toHaveLength(3));
    expect(net.calls(POST_CHAT)[0]?.body).toEqual({ text: 'Great shot' });
    expect(textbox().value).toBe('');

    act(() => live.emit({ type: 'chat', matchId: 'demo', message: saved }));
    expect(items()).toHaveLength(3);
  });

  it('keeps Shift+Enter for new lines and does not send', async () => {
    const user = userEvent.setup();
    const net = mockFetch({ [GET_CHAT]: { body: { messages: [] } } });
    renderApp(<ChatPanel />, { auth: { user: fan } });
    await screen.findByRole('log');

    await user.type(textbox(), 'one{Shift>}{Enter}{/Shift}two');
    expect(textbox().value).toBe('one\ntwo');
    expect(net.calls(POST_CHAT)).toHaveLength(0);
  });

  it('does not send blank messages', async () => {
    const user = userEvent.setup();
    const net = mockFetch({ [GET_CHAT]: { body: { messages: [] } } });
    renderApp(<ChatPanel />, { auth: { user: fan } });
    await screen.findByRole('log');

    expect(sendButton().getAttribute('aria-disabled')).toBe('true');
    await user.type(textbox(), '   {Enter}');
    expect(net.calls(POST_CHAT)).toHaveLength(0);
  });

  it('shows why a message was blocked and keeps the text', async () => {
    const user = userEvent.setup();
    mockFetch({
      [GET_CHAT]: { body: { messages: [] } },
      [POST_CHAT]: { status: 422, body: { error: 'blocked_by_moderation', message: 'Blocked', category: 'profanity', source: 'rules' } },
    });
    renderApp(<ChatPanel />, { auth: { user: fan } });
    await screen.findByRole('log');

    await user.type(textbox(), 'something rude{Enter}');

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('Message blocked by AI moderation: inappropriate language');
    expect(textbox().value).toBe('something rude');
    expect(textbox().getAttribute('aria-invalid')).toBe('true');
    expect(textbox().getAttribute('aria-describedby')).toContain(alert.id);
    expect(items()).toHaveLength(0);
  });

  it('counts down a rate limit, disables sending and keeps the text', async () => {
    const user = userEvent.setup();
    const net = mockFetch({
      [GET_CHAT]: { body: { messages: [] } },
      [POST_CHAT]: { status: 429, body: { error: 'rate_limited', message: 'Too fast', retryAfterSeconds: 7 } },
    });
    renderApp(<ChatPanel />, { auth: { user: fan } });
    await screen.findByRole('log');

    await user.type(textbox(), 'again{Enter}');

    expect(await screen.findByText('Slow down - you can send again in 7s')).toBeTruthy();
    expect(sendButton().getAttribute('aria-disabled')).toBe('true');
    expect(textbox().value).toBe('again');

    await user.click(sendButton());
    await user.type(textbox(), '{Enter}');
    expect(net.calls(POST_CHAT)).toHaveLength(1);
  });

  it('lets the fan send again once the rate limit has passed', async () => {
    const user = userEvent.setup();
    mockFetch({
      [GET_CHAT]: { body: { messages: [] } },
      [POST_CHAT]: { status: 429, body: { error: 'rate_limited', message: 'Too fast', retryAfterSeconds: 1 } },
    });
    renderApp(<ChatPanel />, { auth: { user: fan } });
    await screen.findByRole('log');

    await user.type(textbox(), 'again{Enter}');
    expect(await screen.findByText('Slow down - you can send again in 1s')).toBeTruthy();

    await waitFor(() => expect(screen.queryByText(/Slow down/)).toBeNull(), { timeout: 3000 });
    expect(sendButton().getAttribute('aria-disabled')).toBe('false');
  });

  it('shows other failures inline without losing the text', async () => {
    const user = userEvent.setup();
    mockFetch({
      [GET_CHAT]: { body: { messages: [] } },
      [POST_CHAT]: { status: 400, body: { error: 'message_too_long', message: 'Message is too long (max 280 characters)' } },
    });
    renderApp(<ChatPanel />, { auth: { user: fan } });
    await screen.findByRole('log');

    await user.type(textbox(), 'hello{Enter}');
    expect((await screen.findByRole('alert')).textContent).toBe('Message is too long (max 280 characters)');
    expect(textbox().value).toBe('hello');
  });

  it('says why when the stored session turns out to be expired (a toast, because the form is replaced by "Sign in to chat")', async () => {
    const user = userEvent.setup();
    mockFetch({
      [GET_CHAT]: { body: { messages: [] } },
      [POST_CHAT]: { status: 401, body: { error: 'unauthorized', message: 'Sign in first' } },
    });
    renderApp(<ChatPanel />, { auth: { user: fan } });
    await screen.findByRole('log');

    await user.type(textbox(), 'hello{Enter}');
    await waitFor(() => expect(toasts.getSnapshot().map((t) => t.text)).toContain('Your session expired. Sign in again to keep chatting.'));
    act(() => toasts.clear());
  });

  it('explains an unreachable server', async () => {
    const user = userEvent.setup();
    const net = mockFetch({ [GET_CHAT]: { body: { messages: [] } } });
    renderApp(<ChatPanel />, { auth: { user: fan } });
    await screen.findByRole('log');

    net.fn.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await user.type(textbox(), 'hello{Enter}');
    expect((await screen.findByRole('alert')).textContent).toBe('Cannot reach the server. Check your connection.');
    expect(textbox().value).toBe('hello');
  });

  it('limits messages to 280 characters and shows what is left', async () => {
    const user = userEvent.setup();
    mockFetch({ [GET_CHAT]: { body: { messages: [] } } });
    renderApp(<ChatPanel />, { auth: { user: fan } });
    await screen.findByRole('log');

    expect(textbox().maxLength).toBe(280);
    expect(screen.getByText('280 characters left')).toBeTruthy();
    await user.type(textbox(), 'hello');
    expect(screen.getByText('275 characters left')).toBeTruthy();
  });

  it('offers a "New messages" pill instead of scrolling when the fan has scrolled up', async () => {
    const user = userEvent.setup();
    mockFetch({ [GET_CHAT]: { body: { messages: HISTORY } } });
    const { live } = renderApp(<ChatPanel />);
    const log = await screen.findByRole('log');
    Object.defineProperty(log, 'scrollHeight', { configurable: true, value: 1000 });
    Object.defineProperty(log, 'clientHeight', { configurable: true, value: 200 });
    log.scrollTop = 0;
    fireEvent.scroll(log);

    expect(screen.queryByRole('button', { name: 'New messages' })).toBeNull();
    act(() => live.emit({ type: 'chat', matchId: 'demo', message: msg(3, 'u4', 'Ravi', 'Wicket') }));
    expect(log.scrollTop).toBe(0);

    await user.click(await screen.findByRole('button', { name: 'New messages' }));
    expect(log.scrollTop).toBe(1000);
    expect(screen.queryByRole('button', { name: 'New messages' })).toBeNull();
  });

  it('follows new messages while the fan is at the bottom', async () => {
    mockFetch({ [GET_CHAT]: { body: { messages: HISTORY } } });
    const { live } = renderApp(<ChatPanel />);
    const log = await screen.findByRole('log');
    Object.defineProperty(log, 'scrollHeight', { configurable: true, value: 1000 });
    Object.defineProperty(log, 'clientHeight', { configurable: true, value: 200 });
    log.scrollTop = 800;
    fireEvent.scroll(log);

    act(() => live.emit({ type: 'chat', matchId: 'demo', message: msg(3, 'u4', 'Ravi', 'Wicket') }));
    expect(log.scrollTop).toBe(1000);
    expect(screen.queryByRole('button', { name: 'New messages' })).toBeNull();
  });

  it('shows an empty state, and an error with retry when history cannot load', async () => {
    const user = userEvent.setup();
    let calls = 0;
    mockFetch({
      [GET_CHAT]: () => {
        calls += 1;
        return calls === 1 ? { status: 500, body: { error: 'internal', message: 'boom' } } : { body: { messages: [] } };
      },
    });
    renderApp(<ChatPanel />);

    expect((await screen.findByRole('alert')).textContent).toContain('The server had a problem');
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('No messages yet')).toBeTruthy();
  });

  it('fetches the latest messages again once the socket reconnects', async () => {
    const net = mockFetch({ [GET_CHAT]: { body: { messages: HISTORY } } });
    const { update } = renderApp(<ChatPanel />);
    await screen.findByRole('log');
    expect(net.calls(GET_CHAT)).toHaveLength(1);

    update({ live: { connection: 'reconnecting' } });
    update({ live: { connection: 'live' } });
    await waitFor(() => expect(net.calls(GET_CHAT)).toHaveLength(2));
  });
});
