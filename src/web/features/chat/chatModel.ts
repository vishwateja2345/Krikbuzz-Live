import type { ChatMessageDTO } from '../../../shared/types';

export const MAX_CHAT_LENGTH = 280;
const MAX_KEPT = 300;

/** Union by message id, oldest first, bounded so a long session cannot grow the list forever. */
export function mergeMessages(base: ChatMessageDTO[], incoming: ChatMessageDTO[]): ChatMessageDTO[] {
  const byId = new Map<number, ChatMessageDTO>();
  for (const m of base) byId.set(m.id, m);
  for (const m of incoming) byId.set(m.id, m);
  const all = [...byId.values()].sort((a, b) => a.id - b.id);
  return all.length > MAX_KEPT ? all.slice(all.length - MAX_KEPT) : all;
}

const REASONS: Record<string, string> = {
  profanity: 'inappropriate language',
  harassment: 'harassment or personal attacks',
  hate: 'hateful content',
  threat: 'a threat',
  sexual: 'sexual content',
  self_harm: 'self-harm content',
  spam: 'spam or links',
  pii: 'personal contact details',
};

/** Human wording for the moderation category the server reports. */
export function moderationReason(category: unknown): string {
  if (typeof category !== 'string' || category === '' || category === 'none') return 'it does not follow the chat rules';
  return REASONS[category] ?? category.replace(/_/g, ' ');
}
