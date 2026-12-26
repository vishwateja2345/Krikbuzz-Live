import { useSyncExternalStore } from 'react';

/** Keep in sync with the 960px breakpoint in layout.css. */
export const DESKTOP_QUERY = '(min-width: 960px)';

function mediaList(query: string): MediaQueryList | null {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(query) : null;
}

export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (notify) => {
      const list = mediaList(query);
      list?.addEventListener('change', notify);
      return () => list?.removeEventListener('change', notify);
    },
    () => mediaList(query)?.matches ?? false,
    () => false,
  );
}
