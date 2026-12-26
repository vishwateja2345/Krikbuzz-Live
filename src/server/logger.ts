import pino from 'pino';

export type Logger = pino.Logger;

export function createLogger(level: string, instanceId?: string): Logger {
  return pino({
    level,
    base: instanceId ? { instance: instanceId } : undefined,
    redact: ['req.headers.authorization', 'req.headers.cookie'],
  });
}
