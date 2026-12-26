export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const badRequest = (message: string, code = 'bad_request', extra?: Record<string, unknown>) => new AppError(400, code, message, extra);
export const unauthorized = (message = 'Authentication required', code = 'unauthorized') => new AppError(401, code, message);
export const forbidden = (message = 'You do not have access to this resource', code = 'forbidden') => new AppError(403, code, message);
export const notFound = (message = 'Not found', code = 'not_found') => new AppError(404, code, message);
export const conflict = (message: string, code = 'conflict', extra?: Record<string, unknown>) => new AppError(409, code, message, extra);
export const unprocessable = (message: string, code = 'unprocessable', extra?: Record<string, unknown>) => new AppError(422, code, message, extra);
export const tooMany = (message: string, retryAfterMs: number, code = 'rate_limited') =>
  new AppError(429, code, message, { retryAfterMs, retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)) });
