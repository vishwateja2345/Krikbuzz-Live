/**
 * Typed, feature-detected wrappers around the Web Speech API. Every function takes the environment (normally
 * `window`) as a parameter, so tests can pass fakes and unsupported browsers simply get null / false back.
 */

export const SPEECH_LANG = 'en-IN';
export const READ_ALOUD_KEY = 'kb.readAnswersAloud';

export interface RecognitionAlternative {
  readonly transcript: string;
  readonly confidence: number;
}

export interface RecognitionResult {
  readonly length: number;
  readonly isFinal: boolean;
  readonly [index: number]: RecognitionAlternative;
}

export interface RecognitionEvent {
  readonly resultIndex: number;
  readonly results: { readonly length: number; readonly [index: number]: RecognitionResult };
}

export interface RecognitionErrorEvent {
  readonly error: string;
  readonly message?: string;
}

export interface RecognitionLike {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  maxAlternatives: number;
  onstart: (() => void) | null;
  onresult: ((event: RecognitionEvent) => void) | null;
  onerror: ((event: RecognitionErrorEvent) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

export type RecognitionCtor = new () => RecognitionLike;

export interface VoiceLike {
  lang: string;
  name: string;
}

export interface UtteranceLike {
  text: string;
  lang: string;
  voice: VoiceLike | null;
}

export interface SynthLike {
  speak(utterance: UtteranceLike): void;
  cancel(): void;
  getVoices(): VoiceLike[];
}

export interface SpeechEnv {
  SpeechRecognition?: RecognitionCtor;
  webkitSpeechRecognition?: RecognitionCtor;
  speechSynthesis?: SynthLike;
  SpeechSynthesisUtterance?: new (text: string) => UtteranceLike;
}

const browserEnv = (): SpeechEnv => window as unknown as SpeechEnv;

export function getRecognitionCtor(env: SpeechEnv = browserEnv()): RecognitionCtor | null {
  return env.SpeechRecognition ?? env.webkitSpeechRecognition ?? null;
}

export function isRecognitionSupported(env?: SpeechEnv): boolean {
  return getRecognitionCtor(env) !== null;
}

export function isSynthesisSupported(env: SpeechEnv = browserEnv()): boolean {
  return Boolean(env.speechSynthesis && env.SpeechSynthesisUtterance);
}

/** Plain-language explanation for a SpeechRecognition error code ('' for a deliberate abort). */
export function speechErrorMessage(code: string): string {
  switch (code) {
    case 'not-allowed':
    case 'service-not-allowed':
      return 'Microphone access is blocked. Allow it in your browser settings, or type your question.';
    case 'no-speech':
      return 'I did not hear anything. Tap the microphone and try again.';
    case 'audio-capture':
      return 'No microphone was found. Check that one is connected.';
    case 'network':
      return 'Voice input needs an internet connection. Type your question instead.';
    case 'language-not-supported':
      return 'This browser cannot recognise English (India) speech. Type your question instead.';
    case 'aborted':
      return '';
    default:
      return 'Voice input failed. Try again, or type your question.';
  }
}

export interface RecognizerHandlers {
  onStart?(): void;
  /** Everything heard so far in this session; `isFinal` once the browser has settled on it. */
  onTranscript(text: string, isFinal: boolean): void;
  onError(message: string, code: string): void;
  onEnd(): void;
}

export interface Recognizer {
  start(): void;
  stop(): void;
  abort(): void;
}

const ignoring = (fn: () => void) => () => {
  try {
    fn();
  } catch {
    /* the engine throws when it is already (not) running: nothing to do */
  }
};

export function createRecognizer(handlers: RecognizerHandlers, env?: SpeechEnv, lang = SPEECH_LANG): Recognizer | null {
  const Ctor = getRecognitionCtor(env);
  if (!Ctor) return null;
  const rec = new Ctor();
  rec.lang = lang;
  rec.interimResults = true;
  rec.continuous = false;
  rec.maxAlternatives = 1;
  rec.onstart = () => handlers.onStart?.();
  rec.onresult = (event) => {
    const parts: string[] = [];
    let isFinal = false;
    for (let i = 0; i < event.results.length; i += 1) {
      const result = event.results[i];
      const heard = result?.[0]?.transcript.trim();
      if (!result || !heard) continue;
      parts.push(heard);
      isFinal = result.isFinal;
    }
    if (parts.length > 0) handlers.onTranscript(parts.join(' '), isFinal);
  };
  rec.onerror = (event) => {
    const message = speechErrorMessage(event.error);
    if (message) handlers.onError(message, event.error);
  };
  rec.onend = () => handlers.onEnd();
  return { start: ignoring(() => rec.start()), stop: ignoring(() => rec.stop()), abort: ignoring(() => rec.abort()) };
}

/** Prefers an exact en-IN voice, then any other English voice. */
export function pickVoice(voices: VoiceLike[], lang = SPEECH_LANG): VoiceLike | null {
  const norm = (l: string) => l.replace('_', '-').toLowerCase();
  const wanted = norm(lang);
  const family = wanted.split('-')[0] ?? wanted;
  return (
    voices.find((v) => norm(v.lang) === wanted) ??
    voices.find((v) => norm(v.lang).startsWith(`${family}-`)) ??
    voices.find((v) => norm(v.lang) === family) ??
    null
  );
}

/** Speaks `text`, cutting off anything still being read. Returns false when speech is unavailable or `text` is blank. */
export function speak(text: string, env: SpeechEnv = browserEnv(), lang = SPEECH_LANG): boolean {
  const synth = env.speechSynthesis;
  const Utterance = env.SpeechSynthesisUtterance;
  if (!synth || !Utterance || text.trim() === '') return false;
  synth.cancel();
  const utterance = new Utterance(text);
  const voice = pickVoice(synth.getVoices(), lang);
  utterance.voice = voice;
  utterance.lang = voice?.lang ?? lang;
  synth.speak(utterance);
  return true;
}

export function cancelSpeech(env: SpeechEnv = browserEnv()): void {
  env.speechSynthesis?.cancel();
}

type ReadableStorage = Pick<Storage, 'getItem'>;
type WritableStorage = Pick<Storage, 'setItem'>;

function defaultStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function loadReadAloud(storage: ReadableStorage | null = defaultStorage()): boolean {
  try {
    return storage?.getItem(READ_ALOUD_KEY) === '1';
  } catch {
    return false;
  }
}

export function saveReadAloud(on: boolean, storage: WritableStorage | null = defaultStorage()): void {
  try {
    storage?.setItem(READ_ALOUD_KEY, on ? '1' : '0');
  } catch {
    /* storage unavailable: the choice only lasts for this visit */
  }
}
