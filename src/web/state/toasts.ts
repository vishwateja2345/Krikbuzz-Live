import { useSyncExternalStore } from 'react';

export type ToastKind = 'wicket' | 'six' | 'four' | 'info' | 'success';

export const MAX_TOASTS = 3;
export const TOAST_MS = 4000;

export interface ToastInput {
  kind: ToastKind;
  title?: string;
  text: string;
  /** null keeps the toast until it is dismissed. */
  durationMs?: number | null;
  /** Live toasts that mirror the screen-reader announcer stay silent so nothing is read twice. */
  announce?: boolean;
  action?: { label: string; onClick(): void };
  /** A toast with the same key replaces the earlier one. */
  key?: string;
}

export interface Toast extends ToastInput {
  id: number;
  announce: boolean;
}

type Listener = () => void;

/** Module-level store so non-React code (service worker callbacks) can raise toasts too. */
class ToastStore {
  private items: Toast[] = [];
  private nextId = 1;
  private readonly listeners = new Set<Listener>();
  private readonly timers = new Map<number, ReturnType<typeof setTimeout>>();

  push(input: ToastInput): number {
    const id = this.nextId++;
    const toast: Toast = { announce: true, ...input, id };
    let items = input.key ? this.items.filter((t) => t.key !== input.key) : this.items;
    for (const gone of this.items) if (!items.includes(gone)) this.clearTimer(gone.id);
    items = [...items, toast];
    while (items.length > MAX_TOASTS) {
      const oldest = items[0]!;
      this.clearTimer(oldest.id);
      items = items.slice(1);
    }
    this.items = items;
    const ms = input.durationMs === undefined ? TOAST_MS : input.durationMs;
    if (ms !== null) this.timers.set(id, setTimeout(() => this.dismiss(id), ms));
    this.emit();
    return id;
  }

  dismiss(id: number): void {
    this.clearTimer(id);
    if (!this.items.some((t) => t.id === id)) return;
    this.items = this.items.filter((t) => t.id !== id);
    this.emit();
  }

  clear(): void {
    for (const id of [...this.timers.keys()]) this.clearTimer(id);
    if (this.items.length === 0) return;
    this.items = [];
    this.emit();
  }

  getSnapshot = (): readonly Toast[] => this.items;

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private clearTimer(id: number): void {
    const t = this.timers.get(id);
    if (t !== undefined) clearTimeout(t);
    this.timers.delete(id);
  }

  private emit(): void {
    for (const l of [...this.listeners]) l();
  }
}

export const toasts = new ToastStore();

export function useToasts(): readonly Toast[] {
  return useSyncExternalStore(toasts.subscribe, toasts.getSnapshot, toasts.getSnapshot);
}
