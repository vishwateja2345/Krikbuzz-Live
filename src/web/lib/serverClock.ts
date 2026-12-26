/** Estimate of the server clock, so a device with a wrong clock still knows which balls are live. */
let offsetMs = 0;

/** Call with the `serverTime` of an API response that has just arrived. */
export function noteServerTime(serverTime: number, receivedAt: number = Date.now()): void {
  if (Number.isFinite(serverTime)) offsetMs = serverTime - receivedAt;
}

export function serverNow(): number {
  return Date.now() + offsetMs;
}

export function resetServerClock(): void {
  offsetMs = 0;
}
