import type { ChatMessageDTO } from '../../shared/types';
import type { Config } from '../config';
import type { Db } from '../db';
import type { Logger } from '../logger';
import type { ModerationService } from '../ai/moderation';
import { badRequest, notFound, tooMany, unprocessable } from '../errors';
import type { User } from './users';
import type { Limiter } from './rateLimit';
import type { MatchService } from './matches';

export const MAX_CHAT_LENGTH = 280;

interface ChatRow {
  id: number;
  match_id: string;
  user_id: string;
  user_name: string;
  text: string;
  created_at: Date;
}

const toDTO = (r: ChatRow): ChatMessageDTO => ({
  id: r.id,
  matchId: r.match_id,
  userId: r.user_id,
  name: r.user_name,
  text: r.text,
  ts: new Date(r.created_at).getTime(),
});

/** Collapses whitespace, spaces out control characters, removes invisible ones ("sh\u200bit" must reach moderation as "shit"); ZWJ/ZWNJ stay. */
export function sanitizeChat(raw: string): string {
  return raw
    .normalize('NFC')
    .replace(/[\u00ad\u061c\u115f\u1160\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\u3164\ufeff\uffa0]/g, '')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export class ChatService {
  constructor(
    private readonly cfg: Config,
    private readonly db: Db,
    private readonly matches: MatchService,
    private readonly limiter: Limiter,
    private readonly moderation: ModerationService,
    private readonly log: Logger,
  ) {}

  /**
   * Pipeline: validate -> rate limit (5 accepted messages / 10 s per fan, atomic) -> AI moderation (422 when blocked,
   * the rate-limit slot is handed back) -> store -> broadcast over WebSocket.
   */
  async post(user: User, matchId: string, raw: unknown): Promise<{ message: ChatMessageDTO; moderation: { checkedBy: string; llmChecked: boolean } }> {
    if (typeof raw !== 'string') throw badRequest('text must be a string', 'invalid_text');
    const text = sanitizeChat(raw);
    if (text.length === 0) throw badRequest('Message cannot be empty', 'empty_message');
    if (text.length > MAX_CHAT_LENGTH) throw badRequest(`Message is too long (max ${MAX_CHAT_LENGTH} characters)`, 'message_too_long');
    if (!(await this.matches.exists(matchId))) throw notFound(`Match ${matchId} not found`, 'match_not_found');

    // Cost guard: even blocked attempts are bounded, so nobody can burn the LLM budget with a flood of messages.
    const attempt = await this.limiter.acquire(`chat-attempt:${user.id}`, this.cfg.limits.chatLimit * 4, this.cfg.limits.chatWindowMs);
    if (!attempt.ok) throw tooMany('You are sending messages too quickly', attempt.retryAfterMs);

    const key = `chat:${user.id}`;
    const slot = await this.limiter.acquire(key, this.cfg.limits.chatLimit, this.cfg.limits.chatWindowMs);
    if (!slot.ok) {
      throw tooMany(
        `Rate limit: at most ${this.cfg.limits.chatLimit} messages every ${this.cfg.limits.chatWindowMs / 1000} seconds`,
        slot.retryAfterMs,
      );
    }

    // Checked after the fan's own limit and handed back with it, so a busy room never uses up a fan's allowance.
    const roomKey = `chat-room:${matchId}`;
    let roomToken = '';
    if (this.cfg.limits.chatRoomLimit > 0) {
      const room = await this.limiter.acquire(roomKey, this.cfg.limits.chatRoomLimit, this.cfg.limits.chatRoomWindowMs);
      if (!room.ok) {
        await this.limiter.release(key, slot.token);
        throw tooMany('The chat is very busy right now. Please try again in a moment.', room.retryAfterMs, 'chat_room_busy');
      }
      roomToken = room.token;
    }
    const giveBack = async (): Promise<void> => {
      await this.limiter.release(key, slot.token);
      if (roomToken) await this.limiter.release(roomKey, roomToken);
    };

    let verdict;
    try {
      verdict = await this.moderation.check(text);
    } catch (err) {
      await giveBack();
      throw err;
    }
    if (!verdict.allowed) {
      await giveBack();
      this.db
        .query('insert into moderation_events (match_id, user_id, text, category, source) values ($1, $2, $3, $4, $5)', [
          matchId,
          user.id,
          text.slice(0, 300),
          verdict.category,
          verdict.source,
        ])
        .catch((err: Error) => this.log.warn({ err: err.message }, 'could not record moderation event'));
      throw unprocessable('Your message was blocked by moderation: it looks like ' + verdict.reason + '. Please keep the chat friendly.', 'blocked_by_moderation', {
        category: verdict.category,
        source: verdict.source,
      });
    }

    let message: ChatMessageDTO;
    try {
      const { rows } = await this.db.query<ChatRow>(
        'insert into chat_messages (match_id, user_id, user_name, text) values ($1, $2, $3, $4) returning id, match_id, user_id, user_name, text, created_at',
        [matchId, user.id, user.name, text],
      );
      message = toDTO(rows[0]!);
    } catch (err) {
      await giveBack();
      throw err;
    }
    // The message is stored: a bus hiccup must not turn an accepted message into an error for the sender.
    await this.matches.publish(matchId, { type: 'chat', matchId, message }).catch((err: Error) => this.log.warn({ err: err.message }, 'could not broadcast chat message'));
    return { message, moderation: { checkedBy: verdict.llmChecked ? 'rules+llm' : 'rules', llmChecked: verdict.llmChecked } };
  }

  async recent(matchId: string, limit = 50, beforeId?: number): Promise<ChatMessageDTO[]> {
    const params: unknown[] = [matchId, Math.min(Math.max(limit, 1), 200)];
    let where = 'match_id = $1';
    if (beforeId) {
      params.push(beforeId);
      where += ` and id < $${params.length}`;
    }
    const { rows } = await this.db.query<ChatRow>(
      `select id, match_id, user_id, user_name, text, created_at from chat_messages where ${where} order by id desc limit $2`,
      params,
    );
    return rows.map(toDTO).reverse();
  }

  /** Keeps the table small: only the newest messages per match matter. */
  async prune(matchId: string, keep = 500): Promise<void> {
    await this.db.query(
      `delete from chat_messages where match_id = $1
          and id <= coalesce((select id from chat_messages where match_id = $1 order by id desc offset $2 limit 1), 0)`,
      [matchId, Math.max(0, Math.floor(keep))],
    );
  }
}
