import type { ServerEvent } from '../shared/types';

/** Tiny typed event bus for UI-level notifications (toasts, screen-reader announcements). */
export type Handler<T> = (event: T) => void;

export class Emitter<T> {
  private readonly handlers = new Set<Handler<T>>();

  subscribe(handler: Handler<T>): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  emit(event: T): void {
    for (const h of [...this.handlers]) {
      try {
        h(event);
      } catch (err) {
        console.error('[emitter] handler failed', err);
      }
    }
  }
}

export type ServerEventEmitter = Emitter<ServerEvent>;
