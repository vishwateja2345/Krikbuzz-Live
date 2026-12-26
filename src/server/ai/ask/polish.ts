import type { Logger } from '../../logger';
import { LlmRouter } from '../llm';
import { withTimeout } from './timeout';

const SYSTEM = `You rephrase one answer about a live cricket match in a single friendly sentence of at most 35 words.
Rules: use ONLY what the answer already says. Keep every number and every player or team name exactly as written, keep the same meaning (including any "no" or "not"), add nothing new, no opinions, no predictions, no emojis, no markdown.
Reply with JSON only: {"answer": "<your sentence>"}.`;

const SCHEMA = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] };

/**
 * Asks the LLM to reword a template answer. The result is only a candidate: the caller must run verifyPolish on it,
 * so a wrong number or name from the model can never reach a fan through this path.
 */
export async function polishCandidate(args: { llm: LlmRouter; template: string; timeoutMs: number; log: Logger }): Promise<string | null> {
  const { llm, template, timeoutMs, log } = args;
  try {
    const { value } = await withTimeout(
      llm.completeJson<string>(
        {
          task: 'polish',
          system: SYSTEM,
          user: `Answer to rephrase:\n${template}`,
          json: { name: 'ask_polish', schema: SCHEMA },
          maxTokens: 140,
          temperature: 0.3,
          timeoutMs,
        },
        (v) => (v && typeof v === 'object' && typeof (v as { answer?: unknown }).answer === 'string' ? (v as { answer: string }).answer.trim() : undefined),
      ),
      timeoutMs + 500,
      'ask polish',
    );
    return value;
  } catch (err) {
    log.debug({ err: (err as Error).message }, 'ask polish unavailable');
    return null;
  }
}
