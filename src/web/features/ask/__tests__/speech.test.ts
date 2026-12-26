import { describe, expect, it, vi } from 'vitest';
import {
  READ_ALOUD_KEY,
  SPEECH_LANG,
  cancelSpeech,
  createRecognizer,
  getRecognitionCtor,
  isRecognitionSupported,
  isSynthesisSupported,
  loadReadAloud,
  pickVoice,
  saveReadAloud,
  speak,
  speechErrorMessage,
  type RecognizerHandlers,
  type SpeechEnv,
} from '../speech';
import { FakeRecognition, FakeUtterance, fakeSynth } from './fakes';

const handlers = (): RecognizerHandlers & { transcripts: Array<[string, boolean]>; errors: string[] } => {
  const transcripts: Array<[string, boolean]> = [];
  const errors: string[] = [];
  return {
    transcripts,
    errors,
    onTranscript: (text, isFinal) => transcripts.push([text, isFinal]),
    onError: (message) => errors.push(message),
    onEnd: vi.fn(),
    onStart: vi.fn(),
  };
};

describe('feature detection', () => {
  it('reports unsupported browsers without throwing', () => {
    expect(getRecognitionCtor({})).toBeNull();
    expect(isRecognitionSupported({})).toBe(false);
    expect(createRecognizer(handlers(), {})).toBeNull();
    expect(isSynthesisSupported({})).toBe(false);
    expect(isSynthesisSupported({ speechSynthesis: fakeSynth().synth })).toBe(false);
  });

  it('accepts the prefixed constructor and prefers the standard one', () => {
    class Standard extends FakeRecognition {}
    expect(getRecognitionCtor({ webkitSpeechRecognition: FakeRecognition })).toBe(FakeRecognition);
    expect(getRecognitionCtor({ SpeechRecognition: Standard, webkitSpeechRecognition: FakeRecognition })).toBe(Standard);
    expect(isSynthesisSupported({ speechSynthesis: fakeSynth().synth, SpeechSynthesisUtterance: FakeUtterance })).toBe(true);
  });
});

describe('createRecognizer', () => {
  it('listens once, in English (India), with interim results', () => {
    FakeRecognition.instances = [];
    const h = handlers();
    const recognizer = createRecognizer(h, { webkitSpeechRecognition: FakeRecognition });
    const engine = FakeRecognition.instances[0]!;

    expect(engine).toMatchObject({ lang: 'en-IN', interimResults: true, continuous: false, maxAlternatives: 1 });
    recognizer?.start();
    expect(engine.started).toBe(1);
    expect(h.onStart).toHaveBeenCalled();
  });

  it('forwards interim and final transcripts joined across results', () => {
    FakeRecognition.instances = [];
    const h = handlers();
    createRecognizer(h, { webkitSpeechRecognition: FakeRecognition });
    const engine = FakeRecognition.instances[0]!;

    engine.say(['who is the', false]);
    engine.say(['who is the top scorer', true]);
    engine.say(['how many', true], ['sixes', false]);
    engine.say(['   ', true]);

    expect(h.transcripts).toEqual([
      ['who is the', false],
      ['who is the top scorer', true],
      ['how many sixes', false],
    ]);
  });

  it('turns engine errors into explanations and ignores deliberate aborts', () => {
    FakeRecognition.instances = [];
    const h = handlers();
    createRecognizer(h, { webkitSpeechRecognition: FakeRecognition });
    const engine = FakeRecognition.instances[0]!;

    engine.fail('not-allowed');
    engine.fail('aborted');
    engine.fail('no-speech');
    engine.finish();

    expect(h.errors).toEqual([speechErrorMessage('not-allowed'), speechErrorMessage('no-speech')]);
    expect(h.errors[0]).toContain('Microphone access is blocked');
    expect(h.onEnd).toHaveBeenCalledTimes(1);
  });

  it('survives an engine that is already running or already stopped', () => {
    FakeRecognition.instances = [];
    const recognizer = createRecognizer(handlers(), { webkitSpeechRecognition: FakeRecognition });
    const engine = FakeRecognition.instances[0]!;
    engine.failOnStart = true;
    engine.stop = () => {
      throw new Error('boom');
    };
    expect(() => recognizer?.start()).not.toThrow();
    expect(() => recognizer?.stop()).not.toThrow();
    expect(() => recognizer?.abort()).not.toThrow();
    expect(engine.aborted).toBe(1);
  });

  it('has a message for every documented error code', () => {
    for (const code of ['not-allowed', 'service-not-allowed', 'no-speech', 'audio-capture', 'network', 'language-not-supported', 'something-new']) {
      expect(speechErrorMessage(code).length).toBeGreaterThan(10);
    }
    expect(speechErrorMessage('aborted')).toBe('');
  });
});

describe('voices and speaking', () => {
  const voices = [
    { lang: 'en-US', name: 'Samantha' },
    { lang: 'hi-IN', name: 'Lekha' },
    { lang: 'en_IN', name: 'Rishi' },
    { lang: 'en-GB', name: 'Daniel' },
  ];

  it('prefers an en-IN voice, then any other English one', () => {
    expect(pickVoice(voices)?.name).toBe('Rishi');
    expect(pickVoice(voices.filter((v) => v.name !== 'Rishi'))?.name).toBe('Samantha');
    expect(pickVoice([{ lang: 'hi-IN', name: 'Lekha' }])).toBeNull();
    expect(pickVoice([])).toBeNull();
  });

  it('cancels what is being read, then speaks with the chosen voice', () => {
    const { synth, calls, spoken } = fakeSynth(voices);
    const env: SpeechEnv = { speechSynthesis: synth, SpeechSynthesisUtterance: FakeUtterance };

    expect(speak('Aarav leads with 54.', env)).toBe(true);
    expect(calls).toEqual(['cancel', 'speak']);
    expect(spoken[0]).toMatchObject({ text: 'Aarav leads with 54.', lang: 'en_IN' });
    expect(spoken[0]?.voice?.name).toBe('Rishi');
  });

  it('still speaks in en-IN when the browser lists no voices yet', () => {
    const { synth, spoken } = fakeSynth([]);
    speak('Hello', { speechSynthesis: synth, SpeechSynthesisUtterance: FakeUtterance });
    expect(spoken[0]).toMatchObject({ lang: SPEECH_LANG, voice: null });
  });

  it('does nothing for blank text or without speech support', () => {
    const { synth, calls } = fakeSynth(voices);
    expect(speak('   ', { speechSynthesis: synth, SpeechSynthesisUtterance: FakeUtterance })).toBe(false);
    expect(speak('Hello', {})).toBe(false);
    expect(calls).toEqual([]);
  });

  it('cancels speech on request', () => {
    const { synth, calls } = fakeSynth();
    cancelSpeech({ speechSynthesis: synth });
    cancelSpeech({});
    expect(calls).toEqual(['cancel']);
  });
});

describe('read-aloud preference', () => {
  it('round-trips through storage', () => {
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    expect(loadReadAloud(storage)).toBe(false);
    saveReadAloud(true, storage);
    expect(store.get(READ_ALOUD_KEY)).toBe('1');
    expect(loadReadAloud(storage)).toBe(true);
    saveReadAloud(false, storage);
    expect(loadReadAloud(storage)).toBe(false);
  });

  it('copes with unavailable storage', () => {
    const broken = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
    };
    expect(loadReadAloud(broken)).toBe(false);
    expect(() => saveReadAloud(true, broken)).not.toThrow();
    expect(loadReadAloud(null)).toBe(false);
    expect(() => saveReadAloud(true, null)).not.toThrow();
  });
});
