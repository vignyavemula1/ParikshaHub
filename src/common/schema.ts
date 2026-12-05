import { pgTable, uuid, text, jsonb, integer, timestamp, primaryKey, index, bigserial } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

// Tables every service owns a private copy of, inside its own database.

// Transactional outbox: a service writes its state change AND the message it wants
// to announce in the same DB transaction. A relay publishes rows to RabbitMQ
// afterwards. If the process crashes between the two, the row is still there and
// is published on restart, so state and announced events can never disagree.
export const outbox = pgTable('outbox', {
  seq: bigserial('seq', { mode: 'number' }).primaryKey(),
  id: uuid('id').notNull().unique(),
  exchange: text('exchange').notNull(),
  routingKey: text('routing_key').notNull(),
  message: jsonb('message').notNull(),
  priority: integer('priority').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  publishedAt: timestamp('published_at', { withTimezone: true }),
}, (t) => [index('outbox_unpublished_idx').on(t.seq).where(sql`published_at is null`)]);

// Inbox / idempotent-consumer table: a message ID is recorded in the same
// transaction as the effect of handling it, so a redelivered message is skipped.
export const processedMessages = pgTable('processed_messages', {
  consumer: text('consumer').notNull(),
  messageId: uuid('message_id').notNull(),
  processedAt: timestamp('processed_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.consumer, t.messageId] })]);
