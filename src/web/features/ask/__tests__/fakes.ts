import type { RecognitionErrorEvent, RecognitionEvent, RecognitionLike, SynthLike, UtteranceLike } from '../speech';

/** A scriptable stand-in for the browser's SpeechRecognition engine. */
export class FakeRecognition implements RecognitionLike {
  static instances: FakeRecognition[] = [];
  lang = '';
  interimResults = false;
  continuous = true;
  maxAlternatives = 0;
  onstart: (() => void) | null = null;
  onresult: ((event: RecognitionEvent) => void) | null = null;
  onerror: ((event: RecognitionErrorEvent) => void) | null = null;
  onend: (() => void) | null = null;
  started = 0;
  stopped = 0;
  aborted = 0;
  failOnStart = false;

  constructor() {
    FakeRecognition.instances.push(this);
  }

  start() {
    if (this.failOnStart) throw new Error('InvalidStateError');
    this.started += 1;
    this.onstart?.();
  }

  stop() {
    this.stopped += 1;
  }

  abort() {
    this.aborted += 1;
  }

  /** Each entry is one recognition result: [transcript, isFinal]. */
  say(...parts: Array<[string, boolean]>) {
    const results = parts.map(([transcript, isFinal]) => Object.assign([{ transcript, confidence: 0.9 }], { isFinal }));
    this.onresult?.({ resultIndex: 0, results: results as unknown as RecognitionEvent['results'] });
  }

  fail(code: string) {
    this.onerror?.({ error: code });
  }

  finish() {
    this.onend?.();
  }
}

export class FakeUtterance implements UtteranceLike {
  lang = '';
  voice = null as UtteranceLike['voice'];
  constructor(public text: string) {}
}

export function fakeSynth(voices: Array<{ lang: string; name: string }> = []) {
  const calls: string[] = [];
  const spoken: FakeUtterance[] = [];
  const synth: SynthLike = {
    speak: (u) => {
      calls.push('speak');
      spoken.push(u as FakeUtterance);
    },
    cancel: () => {
      calls.push('cancel');
    },
    getVoices: () => voices,
  };
  return { synth, calls, spoken };
}
