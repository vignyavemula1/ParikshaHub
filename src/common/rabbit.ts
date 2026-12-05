import amqp from 'amqplib';
import { config } from './config.ts';
import { log } from './logger.ts';
import { QUEUES, RETRY_TIERS, type QueueSpec } from './topology.ts';
import { runWithTrace } from './trace.ts';
import type { Envelope } from './events.ts';

// RabbitMQ wrapper.
// Decision: if the broker connection drops, the process exits and its supervisor
// (Docker restart policy / dev supervisor) restarts it. Unacked messages go back
// to the queue, and the outbox keeps unpublished rows, so nothing is lost.

let conn: any;
let pubChannel: any;

export class PermanentError extends Error {
  // Thrown by a handler when retrying cannot help (bad data). Goes straight to the DLQ.
  constructor(message: string) { super(message); this.name = 'PermanentError'; }
}

export async function connectRabbit(): Promise<void> {
  if (conn) return;
  for (let attempt = 1; ; attempt++) {
    try {
      conn = await amqp.connect(config.rabbitUrl, { clientProperties: { connection_name: config.serviceName } });
      break;
    } catch (err) {
      if (attempt >= 60) throw err;
      log.warn('rabbit not ready, retrying', { attempt });
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  conn.on('error', (err: Error) => log.error('rabbit connection error', { err }));
  conn.on('close', () => {
    log.error('rabbit connection closed; exiting so the supervisor restarts us');
    process.exit(75);
  });
  pubChannel = await conn.createConfirmChannel();
  await declareTopology(pubChannel);
}

export async function declareTopology(ch: any) {
  await ch.assertExchange('events', 'topic', { durable: true });
  await ch.assertExchange('jobs', 'topic', { durable: true });
  for (const spec of Object.values(QUEUES)) await declareQueue(ch, spec);
  await ch.bindQueue(QUEUES.auditJobs.name, 'jobs', '#');
}

async function declareQueue(ch: any, spec: QueueSpec) {
  const args: Record<string, unknown> = {};
  if (spec.maxPriority) args['x-max-priority'] = spec.maxPriority;
  await ch.assertQueue(spec.name, { durable: true, arguments: args });
  for (const tier of RETRY_TIERS) {
    await ch.assertQueue(`${spec.name}.${tier.suffix}`, {
      durable: true,
      arguments: { 'x-message-ttl': tier.ttl, 'x-dead-letter-exchange': '', 'x-dead-letter-routing-key': spec.name },
    });
  }
  await ch.assertQueue(`${spec.name}.dlq`, { durable: true });
  for (const b of spec.bindings ?? []) await ch.bindQueue(spec.name, 'events', b);
  if (spec.job) await ch.bindQueue(spec.name, 'jobs', spec.name);
}

/** Publish with publisher confirms. Resolves only when the broker has the message. */
export async function publishRaw(exchange: string, routingKey: string, msg: Envelope, opts: { priority?: number; headers?: Record<string, unknown> } = {}): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    pubChannel.publish(exchange, routingKey, Buffer.from(JSON.stringify(msg)), {
      persistent: true, contentType: 'application/json', messageId: msg.id, priority: opts.priority ?? 0,
      headers: { 'x-trace-id': msg.traceId, ...opts.headers },
    }, (err: Error | null) => (err ? reject(err) : resolve()));
  });
}

export interface ConsumeOptions { prefetch?: number; consumerName?: string }
export type Handler = (msg: Envelope, meta: { attempt: number; routingKey: string; priority: number }) => Promise<void>;

/**
 * Consume a queue. On success: ack. On failure: republish to the next retry tier
 * (1s, 10s, 60s back-off), and after maxAttempts to Q.dlq, then ack. A message is
 * never silently dropped: it is either handled, waiting in a retry queue, or in the DLQ.
 */
export async function consume(spec: QueueSpec, handler: Handler, opts: ConsumeOptions = {}) {
  const ch = await conn.createConfirmChannel();
  await ch.prefetch(opts.prefetch ?? 10);
  const maxAttempts = spec.maxAttempts ?? 5;
  await ch.consume(spec.name, async (raw: any) => {
    if (!raw) return;
    const attempt = Number(raw.properties.headers?.['x-attempt'] ?? 1);
    let msg: Envelope;
    try { msg = JSON.parse(raw.content.toString()); } catch {
      log.error('unparseable message moved to DLQ', { queue: spec.name });
      ch.sendToQueue(`${spec.name}.dlq`, raw.content, { persistent: true, headers: { 'x-error': 'unparseable' } });
      ch.ack(raw); return;
    }
    await runWithTrace(msg.traceId, async () => {
      try {
        await handler(msg, { attempt, routingKey: raw.fields.routingKey, priority: raw.properties.priority ?? 0 });
        ch.ack(raw);
      } catch (err: any) {
        const permanent = err instanceof PermanentError;
        const target = permanent || attempt >= maxAttempts
          ? `${spec.name}.dlq`
          : `${spec.name}.${RETRY_TIERS[Math.min(attempt - 1, RETRY_TIERS.length - 1)].suffix}`;
        log.warn('handler failed', { queue: spec.name, type: msg.type, msgId: msg.id, attempt, target, err });
        try {
          await new Promise<void>((res, rej) => ch.sendToQueue(target, raw.content, {
            persistent: true, contentType: 'application/json', messageId: msg.id, priority: raw.properties.priority ?? 0,
            headers: { ...raw.properties.headers, 'x-attempt': attempt + 1, 'x-error': String(err?.message ?? err).slice(0, 500), 'x-original-routing-key': raw.fields.routingKey },
          }, (e: Error | null) => (e ? rej(e) : res())));
          ch.ack(raw);
        } catch (e) {
          log.error('could not move failed message; requeueing', { err: e });
          ch.nack(raw, false, true);
        }
      }
    });
  }, { consumerTag: `${config.serviceName}-${process.pid}-${spec.name}` });
  log.info('consuming', { queue: spec.name });
}

export async function purgeQueues(names: string[]) {
  const ch = await conn.createChannel();
  for (const n of names) {
    for (const s of ['', ...RETRY_TIERS.map((t) => '.' + t.suffix), '.dlq']) {
      try { await ch.purgeQueue(n + s); } catch { /* ignore */ }
    }
  }
  await ch.close();
}

export async function closeRabbit() { try { conn?.removeAllListeners('close'); await conn?.close(); } catch { /* */ } }
