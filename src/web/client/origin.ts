/**
 * Where the backend lives. Empty (the default): the page's own origin, because the Node server also serves this client.
 * A static host such as Vercel cannot hold the WebSocket, so its build sets VITE_API_ORIGIN to the backend's address.
 */
export function normaliseOrigin(raw: string | undefined): string {
  const value = raw?.trim();
  if (!value) return '';
  try {
    const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
    return url.origin;
  } catch {
    return '';
  }
}

export const API_ORIGIN = normaliseOrigin(import.meta.env.VITE_API_ORIGIN as string | undefined);
