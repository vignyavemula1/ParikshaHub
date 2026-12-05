import { config } from './config.ts';
import { currentTraceId } from './trace.ts';

// Structured JSON logs (one object per line) so logs from every container can be
// grepped or shipped by trace ID.
const levels = { debug: 10, info: 20, warn: 30, error: 40 } as const;
type Level = keyof typeof levels;
const threshold = levels[(config.logLevel as Level)] ?? 20;

function write(level: Level, msg: string, fields?: Record<string, unknown>) {
  if (levels[level] < threshold) return;
  const line: Record<string, unknown> = {
    ts: new Date().toISOString(), level, svc: config.serviceName, traceId: currentTraceId(), msg, ...fields,
  };
  if (fields?.err instanceof Error) {
    line.err = { message: fields.err.message, stack: fields.err.stack };
  }
  (level === 'error' || level === 'warn' ? process.stderr : process.stdout).write(JSON.stringify(line) + '\n');
}

export const log = {
  debug: (msg: string, f?: Record<string, unknown>) => write('debug', msg, f),
  info: (msg: string, f?: Record<string, unknown>) => write('info', msg, f),
  warn: (msg: string, f?: Record<string, unknown>) => write('warn', msg, f),
  error: (msg: string, f?: Record<string, unknown>) => write('error', msg, f),
};
