import { useEffect, useRef } from 'react';
import type { ServerEvent } from '../../../shared/types';
import { useLive } from '../../live/context';

/** Subscribes to the live event stream for the lifetime of the component; `handler` may change every render. */
export function useServerEvents(handler: (event: ServerEvent) => void): void {
  const { subscribe } = useLive();
  const handlerRef = useRef(handler);
  useEffect(() => {
    handlerRef.current = handler;
  });
  useEffect(() => subscribe((event) => handlerRef.current(event)), [subscribe]);
}
