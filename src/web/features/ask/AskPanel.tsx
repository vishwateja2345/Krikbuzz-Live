import { useId, useRef, useState } from 'react';
import type { AskResponse } from '../../../shared/types';
import { api, ApiError } from '../../client/http';
import { useLive } from '../../live/context';
import { describeError } from '../shared/errors';
import { MicIcon } from '../shared/icons';
import { LiveRegion } from '../shared/PanelStates';
import { useCountdownSeconds } from '../shared/useCountdown';
import { AnswerCard } from './AnswerCard';
import { MAX_QUESTION_LENGTH, SUGGESTIONS, type AskEntry } from './askModel';
import { cancelSpeech } from './speech';
import { useReadAloud } from './useReadAloud';
import { useVoiceInput } from './useVoiceInput';
import './ask.css';

const MAX_HISTORY = 20;

export default function AskPanel() {
  const { matchId } = useLive();
  const uid = useId();
  const headingId = `${uid}-title`;
  const inputId = `${uid}-input`;
  const [question, setQuestion] = useState('');
  const [entries, setEntries] = useState<AskEntry[]>([]);
  const [inputError, setInputError] = useState<string | null>(null);
  const [retryUntil, setRetryUntil] = useState<number | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const nextId = useRef(1);
  const inputRef = useRef<HTMLInputElement>(null);
  const wait = useCountdownSeconds(retryUntil);
  const readAloud = useReadAloud();
  const busy = entries.some((e) => e.state === 'pending');
  const blocked = busy || wait > 0;

  const patch = (id: number, change: Partial<AskEntry>) => setEntries((prev) => prev.map((e) => (e.id === id ? { ...e, ...change } : e)));

  const run = async (id: number, text: string) => {
    patch(id, { state: 'pending', error: undefined });
    let response: AskResponse;
    try {
      response = await api<AskResponse>(`/api/matches/${matchId}/ask`, { body: { question: text } });
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        const seconds = err.retryAfterSeconds ?? 10;
        setRetryUntil(Date.now() + seconds * 1000);
        patch(id, { state: 'error', error: `You are asking too quickly. Try again in ${seconds}s.` });
      } else {
        patch(id, { state: 'error', error: describeError(err, 'Could not get an answer. Please try again.') });
      }
      return;
    }
    patch(id, { state: 'done', response });
    setAnnouncement(response.refused ? `Cannot answer: ${response.answer}` : `Answer: ${response.answer}`);
    readAloud.read(response.answer);
  };

  const submit = (raw: string) => {
    const text = raw.trim();
    if (!text) {
      setInputError('Type or say a question first.');
      inputRef.current?.focus();
      return;
    }
    if (blocked) return;
    setInputError(null);
    const id = nextId.current;
    nextId.current += 1;
    setEntries((prev) => [{ id, question: text, state: 'pending' as const }, ...prev].slice(0, MAX_HISTORY));
    setQuestion('');
    void run(id, text);
  };

  const voice = useVoiceInput((text, isFinal) => {
    setQuestion(text);
    if (isFinal) submit(text);
  });

  const toggleMic = () => {
    if (voice.listening) {
      voice.stop();
      return;
    }
    cancelSpeech();
    setInputError(null);
    voice.start();
  };

  const retry = (entry: AskEntry) => {
    if (!blocked) void run(entry.id, entry.question);
  };

  return (
    <section className="card ask" aria-labelledby={headingId}>
      <h2 id={headingId} className="card__title">
        Ask the match
      </h2>
      <form
        className="ask__form"
        onSubmit={(e) => {
          e.preventDefault();
          submit(question);
        }}
      >
        <label className="field__label" htmlFor={inputId}>
          Ask a question about this match
        </label>
        <div className="ask__row">
          <input
            ref={inputRef}
            id={inputId}
            className="input ask__input"
            type="text"
            enterKeyHint="send"
            autoComplete="off"
            maxLength={MAX_QUESTION_LENGTH}
            placeholder="For example: who is the top scorer?"
            value={question}
            aria-invalid={inputError ? true : undefined}
            aria-describedby={inputError ? `${uid}-error` : undefined}
            onChange={(e) => {
              setQuestion(e.target.value);
              if (inputError) setInputError(null);
            }}
          />
          {voice.supported ? (
            <button type="button" className="btn btn--secondary ask__mic" aria-pressed={voice.listening} onClick={toggleMic}>
              <MicIcon />
              <span className="sr-only">Ask by voice</span>
            </button>
          ) : null}
          <button type="submit" className="btn btn--primary ask__send" aria-disabled={blocked}>
            {wait > 0 ? `Wait ${wait}s` : 'Ask'}
          </button>
        </div>
        {voice.listening ? (
          <p className="ask__listening" role="status">
            Listening...
          </p>
        ) : null}
        {inputError ? (
          <p id={`${uid}-error`} className="field__error" role="alert">
            {inputError}
          </p>
        ) : null}
        {voice.error ? (
          <p className="field__error" role="alert">
            {voice.error}
          </p>
        ) : null}
        {!voice.supported ? <p className="field__hint">Voice input is not supported in this browser. You can still type your question.</p> : null}
      </form>

      <div className="ask__chips" role="group" aria-label="Suggested questions">
        {SUGGESTIONS.map((s) => (
          <button key={s} type="button" className="btn btn--secondary btn--sm ask__chip" aria-disabled={blocked} onClick={() => submit(s)}>
            {s}
          </button>
        ))}
      </div>

      {readAloud.supported ? (
        <label className="ask__toggle">
          <input type="checkbox" role="switch" checked={readAloud.enabled} onChange={(e) => readAloud.toggle(e.target.checked)} />
          <span>Read answers aloud</span>
        </label>
      ) : null}

      {entries.length > 0 ? (
        <ul className="list ask__history" aria-label="Questions and answers">
          {entries.map((entry) => (
            <AnswerCard key={entry.id} entry={entry} onRetry={retry} />
          ))}
        </ul>
      ) : (
        <p className="muted ask__intro">Answers use the stored ball-by-ball data, so every number can be checked.</p>
      )}
      <LiveRegion message={announcement} />
    </section>
  );
}
