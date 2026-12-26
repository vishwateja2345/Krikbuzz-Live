import { useCallback, useEffect, useRef, useState } from 'react';
import { cancelSpeech, isSynthesisSupported, loadReadAloud, saveReadAloud, speak } from './speech';

/** "Read answers aloud": the choice survives reloads; speech stops when the panel goes away. */
export function useReadAloud() {
  const [supported] = useState(() => isSynthesisSupported());
  const [enabled, setEnabled] = useState(() => loadReadAloud());
  const enabledRef = useRef(enabled);
  useEffect(() => {
    enabledRef.current = enabled;
  });

  useEffect(() => () => cancelSpeech(), []);

  const toggle = useCallback((on: boolean) => {
    setEnabled(on);
    saveReadAloud(on);
    if (!on) cancelSpeech();
  }, []);

  const read = useCallback((text: string) => {
    if (enabledRef.current) speak(text);
  }, []);

  return { supported, enabled, toggle, read };
}
