import type { AskResponse, InningsSummaryDTO, ServerEvent } from '../../shared/types';
import type { Config } from '../config';
import type { Db } from '../db';
import type { Logger } from '../logger';
import type { DeliveredBall } from '../services/matches';
import type { LlmRouter } from './llm';

/**
 * Seams between the HTTP/realtime layer and the feature engines. Every engine:
 *  - works with NO LLM configured (llm.enabled === false) by falling back to deterministic behaviour,
 *  - never throws from enqueue/onBall/onInningsEnd and never blocks the live ball feed.
 */
export type Publish = (matchId: string, event: ServerEvent, userId?: string) => Promise<void>;

export interface CommentaryDeps {
  cfg: Config;
  db: Db;
  llm: LlmRouter;
  log: Logger;
  publish: Publish;
}

export interface CommentaryEngine {
  start(): void;
  stop(): Promise<void>;
  /** Called right after a ball is committed. Returns immediately. */
  enqueue(d: DeliveredBall): void;
  stats(): Record<string, unknown>;
}

export interface AskDeps {
  cfg: Config;
  db: Db;
  llm: LlmRouter;
  log: Logger;
}

export interface AskEngine {
  ask(input: { matchId: string; question: string }): Promise<AskResponse>;
}

export interface SummaryDeps {
  cfg: Config;
  db: Db;
  llm: LlmRouter;
  log: Logger;
  publish: Publish;
}

export interface SummaryEngine {
  /** Called when a delivery ended an innings (d.ball.inningsEnd). Generates, stores and publishes the summary. */
  onInningsEnd(d: DeliveredBall): Promise<void>;
  list(matchId: string, game?: number): Promise<InningsSummaryDTO[]>;
}

export interface PushSubscriptionInput {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface PushDeps {
  cfg: Config;
  db: Db;
  log: Logger;
}

export interface PushEngine {
  /** False when web-push could not be initialised (the rest of the app keeps working). */
  readonly enabled: boolean;
  /** Loads or creates the VAPID key pair (env first, then the app_settings table). */
  init(): Promise<void>;
  publicKey(): string | null;
  subscribe(input: { subscription: PushSubscriptionInput; matchId: string; userId: string | null; events?: string[] }): Promise<void>;
  unsubscribe(endpoint: string): Promise<void>;
  /** Sends a test notification to one stored subscription. false when the endpoint is unknown. */
  sendTest(endpoint: string): Promise<boolean>;
  /** Called after every committed ball: notifies wicket subscribers (throttled). Never throws, never blocks. */
  onBall(d: DeliveredBall): void;
  stats(): Record<string, unknown>;
}
