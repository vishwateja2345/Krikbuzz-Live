import { useCallback, useEffect, useRef, useState } from 'react';
import { createRecognizer, isRecognitionSupported, type Recognizer } from './speech';

const UNSUPPORTED = 'Voice input is not supported in this browser. Type your question instead.';

/** Microphone input for a single question: `onTranscript` receives interim text, then the final text. */
export function useVoiceInput(onTranscript: (text: string, isFinal: boolean) => void) {
  const [supported] = useState(() => isRecognitionSupported());
  const [listening, setListening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const recognizer = useRef<Recognizer | null>(null);
  const handler = useRef(onTranscript);
  useEffect(() => {
    handler.current = onTranscript;
  });

  useEffect(() => () => recognizer.current?.abort(), []);

  const start = useCallback(() => {
    setError(null);
    recognizer.current?.abort();
    const created: Recognizer | null = createRecognizer({
      onStart: () => setListening(true),
      onTranscript: (text, isFinal) => handler.current(text, isFinal),
      onError: (message) => setError(message),
      // An aborted session must not switch off the one that replaced it.
      onEnd: () => {
        if (recognizer.current === created) setListening(false);
      },
    });
    recognizer.current = created;
    if (!created) {
      setError(UNSUPPORTED);
      return;
    }
    setListening(true);
    created.start();
  }, []);

  const stop = useCallback(() => recognizer.current?.stop(), []);

  return { supported, listening, error, start, stop };
}
