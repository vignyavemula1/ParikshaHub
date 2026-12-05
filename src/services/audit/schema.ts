import { pgTable, uuid, text, integer, timestamp, jsonb, index, bigserial } from 'drizzle-orm/pg-core';
export { outbox, processedMessages } from '../../common/schema.ts';

// Audit service: an append-only copy of every event and every job dispatched on
// the broker. It is the platform's history: traces are read from it, and read
// models (query service) and the merit list (result service) can be rebuilt from it.
export const eventLog = pgTable('event_log', {
  seq: bigserial('seq', { mode: 'number' }).primaryKey(),
  id: uuid('id').notNull().unique(),
  exchange: text('exchange').notNull(),
  routingKey: text('routing_key').notNull(),
  type: text('type').notNull(),
  version: integer('version').notNull(),
  producer: text('producer').notNull(),
  traceId: text('trace_id').notNull(),
  key: text('key'),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  envelope: jsonb('envelope').notNull(),
}, (t) => [index('event_log_trace_idx').on(t.traceId), index('event_log_type_idx').on(t.type, t.seq), index('event_log_key_idx').on(t.key)]);
