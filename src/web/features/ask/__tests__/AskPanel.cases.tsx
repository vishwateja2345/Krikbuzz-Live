import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AskResponse } from '../../../../shared/types';
import { mockFetch, renderApp, type Reply } from '../../shared/__tests__/testkit';
import AskPanel from '../AskPanel';
import { factRows, formatFact, humanizeKey } from '../askModel';
import { READ_ALOUD_KEY } from '../speech';
import { SILENCE_LIMIT_MS, START_LIMIT_MS } from '../useVoiceInput';
import { FakeRecognition, FakeUtterance, fakeSynth } from './fakes';

const ASK = 'POST /api/matches/demo/ask';

const grounded: AskResponse = {
  answer: 'Aarav Malhotra is the top scorer with 54 runs off 31 balls.',
  intent: 'top_scorer',
  refused: false,
  grounded: true,
  asOfSeq: 123,
  plannedBy: 'rules',
  phrasedBy: 'template',
  facts: { top_scorer: 'Aarav Malhotra', runs: 54, balls: 31, strikeRate: 174.19 },
};

const refusal: AskResponse = {
  answer: 'I can only answer from the recorded deliveries, so I cannot say who will win.',
  intent: 'unanswerable',
  refused: true,
  grounded: false,
  asOfSeq: 123,
  plannedBy: 'none',
  phrasedBy: 'template',
};

const win = window as unknown as Record<string, unknown>;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const key of ['SpeechRecognition', 'webkitSpeechRecognition', 'speechSynthesis', 'SpeechSynthesisUtterance']) delete win[key];
  localStorage.clear();
  FakeRecognition.instances = [];
});

const questionBox = () => screen.getByLabelText('Ask a question about this match') as HTMLInputElement;
const history = () => within(screen.getByRole('list', { name: 'Questions and answers' }));

function installVoice() {
  win.webkitSpeechRecognition = FakeRecognition;
}

function installSpeech(voices = [{ lang: 'en-IN', name: 'Veena' }]) {
  const fake = fakeSynth(voices);
  win.speechSynthesis = fake.synth;
  win.SpeechSynthesisUtterance = FakeUtterance;
  return fake;
}

describe('AskPanel', () => {
  it('offers the suggested questions and asks one with a single click', async () => {
    const user = userEvent.setup();
    const net = mockFetch({ [ASK]: { body: grounded } });
    renderApp(<AskPanel />);

    expect(screen.getByRole('heading', { name: 'Ask the match', level: 2 })).toBeTruthy();
    const chips = within(screen.getByRole('group', { name: 'Suggested questions' })).getAllByRole('button');
    expect(chips.map((c) => c.textContent)).toEqual([
      'Who is the top scorer?',
      'What is the run rate?',
      'How many sixes so far?',
      'Who has taken the most wickets?',
      'Who is batting?',
      'Who will win?',
    ]);

    await user.click(screen.getByRole('button', { name: 'Who is the top scorer?' }));
    expect(await screen.findByText(grounded.answer)).toBeTruthy();
    expect(net.calls(ASK)[0]?.body).toEqual({ question: 'Who is the top scorer?' });
    expect(history().getByText('Who is the top scorer?')).toBeTruthy();
  });

  it('shows what a grounded answer is based on and the facts used', async () => {
    const user = userEvent.setup();
    mockFetch({ [ASK]: { body: grounded } });
    renderApp(<AskPanel />);

    await user.click(screen.getByRole('button', { name: 'Who is the top scorer?' }));
    expect(await screen.findByText('Based on the match data up to ball #123')).toBeTruthy();

    const details = screen.getByText('Facts used').closest('details') as HTMLDetailsElement;
    expect(details.open).toBe(false);
    const facts = within(details);
    expect(facts.getByText('Top scorer').nextElementSibling?.textContent).toBe('Aarav Malhotra');
    expect(facts.getByText('Runs').nextElementSibling?.textContent).toBe('54');
    expect(facts.getByText('Strike rate').nextElementSibling?.textContent).toBe('174.19');
  });

  it('shows a refusal as an information notice, not an error', async () => {
    const user = userEvent.setup();
    mockFetch({ [ASK]: { body: refusal } });
    renderApp(<AskPanel />);

    await user.click(screen.getByRole('button', { name: 'Who will win?' }));

    expect(await screen.findByText('Cannot answer that one')).toBeTruthy();
    expect(history().getByText(refusal.answer)).toBeTruthy();
    expect(screen.queryByText(/Based on the match data/)).toBeNull();
    expect(screen.queryByText('Facts used')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(document.querySelector('.ask__notice')).toBeTruthy();
  });

  it('marks answers that an LLM phrased', async () => {
    const user = userEvent.setup();
    mockFetch({ [ASK]: { body: { ...grounded, phrasedBy: 'llm' } } });
    renderApp(<AskPanel />);
    await user.click(screen.getByRole('button', { name: 'Who is batting?' }));
    expect(await screen.findByText('AI phrased')).toBeTruthy();
  });

  it('sends a typed question with Enter, clears the box and keeps the newest answer first', async () => {
    const user = userEvent.setup();
    const answers = [grounded, { ...grounded, answer: 'The run rate is 8.4.', facts: undefined }];
    const net = mockFetch({ [ASK]: () => ({ body: answers.shift() }) });
    renderApp(<AskPanel />);

    await user.type(questionBox(), 'who is top{Enter}');
    expect(await screen.findByText(grounded.answer)).toBeTruthy();
    expect(questionBox().value).toBe('');
    expect(net.calls(ASK)[0]?.body).toEqual({ question: 'who is top' });

    await user.type(questionBox(), 'run rate?');
    await user.click(screen.getByRole('button', { name: 'Ask' }));
    expect(await screen.findByText('The run rate is 8.4.')).toBeTruthy();

    const entries = history().getAllByRole('listitem');
    expect(entries).toHaveLength(2);
    expect(entries[0]?.textContent).toContain('run rate?');
    expect(entries[1]?.textContent).toContain('who is top');
  });

  it('shows a pending state and ignores new questions until the answer is in', async () => {
    const user = userEvent.setup();
    let finish: (reply: Reply) => void = () => undefined;
    const net = mockFetch({
      [ASK]: () =>
        new Promise<Reply>((resolve) => {
          finish = resolve;
        }),
    });
    renderApp(<AskPanel />);

    await user.click(screen.getByRole('button', { name: 'Who is batting?' }));
    expect(await screen.findByText('Checking the match data...')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Ask' }).getAttribute('aria-disabled')).toBe('true');

    await user.click(screen.getByRole('button', { name: 'Who will win?' }));
    expect(net.calls(ASK)).toHaveLength(1);

    finish({ body: grounded });
    expect(await screen.findByText(grounded.answer)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Ask' }).getAttribute('aria-disabled')).toBe('false');
  });

  it('asks for a question before sending anything', async () => {
    const user = userEvent.setup();
    const net = mockFetch({ [ASK]: { body: grounded } });
    renderApp(<AskPanel />);

    await user.click(screen.getByRole('button', { name: 'Ask' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Type or say a question first.');
    expect(questionBox().getAttribute('aria-invalid')).toBe('true');
    expect(net.calls(ASK)).toHaveLength(0);
  });

  it('handles a rate limit politely and blocks asking until it ends', async () => {
    const user = userEvent.setup();
    const net = mockFetch({ [ASK]: { status: 429, body: { error: 'rate_limited', message: 'slow', retryAfterSeconds: 9 } } });
    renderApp(<AskPanel />);

    await user.click(screen.getByRole('button', { name: 'Who is batting?' }));
    expect((await screen.findByRole('alert')).textContent).toContain('You are asking too quickly. Try again in 9s.');
    const waiting = screen.getByRole('button', { name: 'Wait 9s' });
    expect(waiting.getAttribute('aria-disabled')).toBe('true');

    await user.click(screen.getByRole('button', { name: 'Who will win?' }));
    expect(net.calls(ASK)).toHaveLength(1);
  });

  it('retries a failed question in place', async () => {
    const user = userEvent.setup();
    let calls = 0;
    const net = mockFetch({
      [ASK]: () => {
        calls += 1;
        return calls === 1 ? { status: 500, body: { error: 'internal', message: 'boom' } } : { body: grounded };
      },
    });
    renderApp(<AskPanel />);

    await user.click(screen.getByRole('button', { name: 'Who is the top scorer?' }));
    expect((await screen.findByRole('alert')).textContent).toContain('The server had a problem');

    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(grounded.answer)).toBeTruthy();
    expect(net.calls(ASK)).toHaveLength(2);
    expect(history().getAllByRole('listitem')).toHaveLength(1);
  });

  it('announces answers to screen readers', async () => {
    const user = userEvent.setup();
    mockFetch({ [ASK]: { body: grounded } });
    renderApp(<AskPanel />);
    await user.click(screen.getByRole('button', { name: 'Who is the top scorer?' }));
    expect(await screen.findByText(`Answer: ${grounded.answer}`)).toBeTruthy();
  });
});

describe('AskPanel voice input', () => {
  it('listens, shows the live transcript and asks automatically on the final result', async () => {
    installVoice();
    const user = userEvent.setup();
    const net = mockFetch({ [ASK]: { body: grounded } });
    renderApp(<AskPanel />);

    const mic = screen.getByRole('button', { name: 'Ask by voice' });
    expect(mic.getAttribute('aria-pressed')).toBe('false');
    await user.click(mic);

    expect(mic.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('Listening...')).toBeTruthy();
    const engine = FakeRecognition.instances[0]!;
    expect(engine).toMatchObject({ lang: 'en-IN', interimResults: true });

    act(() => engine.say(['who is the', false]));
    expect(questionBox().value).toBe('who is the');
    expect(net.calls(ASK)).toHaveLength(0);

    act(() => engine.say(['who is the top scorer', true]));
    await waitFor(() => expect(net.calls(ASK)).toHaveLength(1));
    expect(net.calls(ASK)[0]?.body).toEqual({ question: 'who is the top scorer' });

    act(() => engine.finish());
    expect(screen.queryByText('Listening...')).toBeNull();
    expect(mic.getAttribute('aria-pressed')).toBe('false');
    expect(await screen.findByText(grounded.answer)).toBeTruthy();
  });

  it('stops listening when the microphone button is pressed again', async () => {
    installVoice();
    const user = userEvent.setup();
    mockFetch({ [ASK]: { body: grounded } });
    renderApp(<AskPanel />);

    const mic = screen.getByRole('button', { name: 'Ask by voice' });
    await user.click(mic);
    await user.click(mic);
    expect(FakeRecognition.instances[0]?.stopped).toBe(1);
    // some engines never report the end: the button must not stay on "listening"
    expect(mic.getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByText('Listening...')).toBeNull();
  });

  it('gives up when the engine never starts, so the button does not stay on listening forever', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    class MuteRecognition extends FakeRecognition {
      override start() {
        this.started += 1;
      }
    }
    win.webkitSpeechRecognition = MuteRecognition;
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mockFetch({ [ASK]: { body: grounded } });
    renderApp(<AskPanel />);

    const mic = screen.getByRole('button', { name: 'Ask by voice' });
    await user.click(mic);
    expect(screen.getByText('Listening...')).toBeTruthy();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(START_LIMIT_MS + 50);
    });
    expect(screen.queryByText('Listening...')).toBeNull();
    expect(mic.getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByRole('alert').textContent).toContain('Voice input did not start');
    expect(FakeRecognition.instances[0]?.aborted).toBe(1);
  });

  it('stops after a stretch of silence once the engine has started', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    installVoice();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    mockFetch({ [ASK]: { body: grounded } });
    renderApp(<AskPanel />);

    await user.click(screen.getByRole('button', { name: 'Ask by voice' }));
    act(() => FakeRecognition.instances[0]!.say(['who is', false]));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SILENCE_LIMIT_MS - 1000);
    });
    expect(screen.getByText('Listening...')).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(screen.queryByText('Listening...')).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain('I did not hear anything');
  });

  it('clears the "type a question" message when the fan switches to the microphone', async () => {
    installVoice();
    const user = userEvent.setup();
    mockFetch({ [ASK]: { body: grounded } });
    renderApp(<AskPanel />);

    await user.click(screen.getByRole('button', { name: 'Ask' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Type or say a question first.');
    expect(document.activeElement).toBe(questionBox());

    await user.click(screen.getByRole('button', { name: 'Ask by voice' }));
    expect(screen.queryByText('Type or say a question first.')).toBeNull();
  });

  it('explains a blocked microphone', async () => {
    installVoice();
    const user = userEvent.setup();
    mockFetch({ [ASK]: { body: grounded } });
    renderApp(<AskPanel />);

    await user.click(screen.getByRole('button', { name: 'Ask by voice' }));
    const engine = FakeRecognition.instances[0]!;
    act(() => {
      engine.fail('not-allowed');
      engine.finish();
    });

    expect((await screen.findByRole('alert')).textContent).toContain('Microphone access is blocked');
    expect(screen.getByRole('button', { name: 'Ask by voice' }).getAttribute('aria-pressed')).toBe('false');
  });

  it('says so when the browser has no speech recognition, and still lets the fan type', () => {
    mockFetch({ [ASK]: { body: grounded } });
    renderApp(<AskPanel />);

    expect(screen.queryByRole('button', { name: 'Ask by voice' })).toBeNull();
    expect(screen.getByText('Voice input is not supported in this browser. You can still type your question.')).toBeTruthy();
    expect(questionBox()).toBeTruthy();
  });
});

describe('AskPanel read aloud', () => {
  it('is hidden when the browser cannot speak', () => {
    mockFetch();
    renderApp(<AskPanel />);
    expect(screen.queryByRole('switch', { name: 'Read answers aloud' })).toBeNull();
  });

  it('reads the answer aloud only while the toggle is on, and remembers the choice', async () => {
    const speech = installSpeech();
    const user = userEvent.setup();
    mockFetch({ [ASK]: { body: grounded } });
    renderApp(<AskPanel />);

    const toggle = screen.getByRole('switch', { name: 'Read answers aloud' }) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Who is batting?' }));
    await screen.findByText(grounded.answer);
    expect(speech.spoken).toHaveLength(0);

    await user.click(toggle);
    expect(toggle.checked).toBe(true);
    expect(localStorage.getItem(READ_ALOUD_KEY)).toBe('1');

    await user.click(screen.getByRole('button', { name: 'Who is the top scorer?' }));
    await waitFor(() => expect(speech.spoken).toHaveLength(1));
    expect(speech.spoken[0]?.text).toBe(grounded.answer);
    expect(speech.spoken[0]?.lang).toBe('en-IN');
    expect(speech.calls.slice(-2)).toEqual(['cancel', 'speak']);

    await user.click(toggle);
    expect(localStorage.getItem(READ_ALOUD_KEY)).toBe('0');
    expect(speech.calls.at(-1)).toBe('cancel');
  });

  it('starts switched on when the fan chose that before', () => {
    installSpeech();
    localStorage.setItem(READ_ALOUD_KEY, '1');
    mockFetch();
    renderApp(<AskPanel />);
    expect((screen.getByRole('switch', { name: 'Read answers aloud' }) as HTMLInputElement).checked).toBe(true);
  });

  it('stops the speech before it starts listening', async () => {
    installVoice();
    const speech = installSpeech();
    const user = userEvent.setup();
    mockFetch();
    renderApp(<AskPanel />);

    await user.click(screen.getByRole('button', { name: 'Ask by voice' }));
    expect(speech.calls).toContain('cancel');
  });
});

describe('askModel', () => {
  it('turns server keys into readable labels and values', () => {
    expect(humanizeKey('top_scorer')).toBe('Top scorer');
    expect(humanizeKey('strikeRate')).toBe('Strike rate');
    expect(formatFact(null)).toBe('none');
    expect(formatFact(174.1934)).toBe('174.19');
    expect(formatFact(true)).toBe('yes');
    expect(formatFact([])).toBe('none');
    expect(formatFact(['a', 'b'])).toBe('a; b');
    expect(formatFact({ batter_name: 'Aarav', runs: 54 })).toBe('Batter name: Aarav, Runs: 54');
    expect(formatFact(Array.from({ length: 10 }, (_, i) => i))).toBe('0; 1; 2; 3; 4; 5; 6; 7 (+2 more)');
    expect(factRows(undefined)).toEqual([]);
    expect(factRows({ over_runs: [1, 2] })).toEqual([{ label: 'Over runs', value: '1; 2' }]);
  });
});
