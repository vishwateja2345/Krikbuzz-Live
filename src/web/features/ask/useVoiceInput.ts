import { useCallback, useEffect, useRef, useState } from 'react';
import { createRecognizer, isRecognitionSupported, type Recognizer } from './speech';

const UNSUPPORTED = 'Voice input is not supported in this browser. Type your question instead.';
const NOT_STARTED = 'Voice input did not start. Check the microphone permission, or type your question.';
const SILENT = 'I did not hear anything. Tap the microphone and try again.';

/** Time to answer the permission prompt and for the engine to start. */
export const START_LIMIT_MS = 20_000;
/** Silence (or a stalled engine) after it started; real engines report `no-speech` on their own well before this. */
export const SILENCE_LIMIT_MS = 12_000;

/** Microphone input for a single question: `onTranscript` receives interim text, then the final text. */
export function useVoiceInput(onTranscript: (text: string, isFinal: boolean) => void) {
  const [supported] = useState(() => isRecognitionSupported());
  const [listening, setListening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const recognizer = useRef<Recognizer | null>(null);
  const watchdog = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handler = useRef(onTranscript);
  useEffect(() => {
    handler.current = onTranscript;
  });

  const disarm = useCallback(() => {
    if (watchdog.current !== null) clearTimeout(watchdog.current);
    watchdog.current = null;
  }, []);

  // Some browsers expose the API but never run it (no engine behind it): the button must not stay on "listening".
  const arm = useCallback(
    (ms: number, message: string) => {
      disarm();
      watchdog.current = setTimeout(() => {
        watchdog.current = null;
        recognizer.current?.abort();
        setListening(false);
        setError(message);
      }, ms);
    },
    [disarm],
  );

  useEffect(
    () => () => {
      disarm();
      recognizer.current?.abort();
    },
    [disarm],
  );

  const start = useCallback(() => {
    setError(null);
    disarm();
    recognizer.current?.abort();
    const created: Recognizer | null = createRecognizer({
      onStart: () => {
        setListening(true);
        arm(SILENCE_LIMIT_MS, SILENT);
      },
      onTranscript: (text, isFinal) => {
        if (isFinal) disarm();
        else arm(SILENCE_LIMIT_MS, SILENT);
        handler.current(text, isFinal);
      },
      onError: (message) => {
        disarm();
        setError(message);
      },
      // An aborted session must not switch off the one that replaced it.
      onEnd: () => {
        if (recognizer.current !== created) return;
        disarm();
        setListening(false);
      },
    });
    recognizer.current = created;
    if (!created) {
      setError(UNSUPPORTED);
      return;
    }
    setListening(true);
    arm(START_LIMIT_MS, NOT_STARTED);
    created.start();
  }, [arm, disarm]);

  // The engine still delivers what it heard before `stop()`, but the button should not claim to listen meanwhile.
  const stop = useCallback(() => {
    disarm();
    recognizer.current?.stop();
    setListening(false);
  }, [disarm]);

  return { supported, listening, error, start, stop };
}
