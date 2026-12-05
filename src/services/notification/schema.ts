import { pgTable, uuid, text, integer, timestamp, unique, index, boolean, bigserial, jsonb } from 'drizzle-orm/pg-core';
export { outbox, processedMessages } from '../../common/schema.ts';

// Notification service: contacts projection, one row per (candidate, notification, channel).
export const contacts = pgTable('contacts', {
  candidateId: uuid('candidate_id').primaryKey(),
  rollNumber: text('roll_number').notNull(),
  phone: text('phone').notNull(),
  whatsappOptIn: boolean('whatsapp_opt_in').notNull(),
  schemaVersion: integer('schema_version').notNull(), // which event version we learnt this from (scenario 17)
});

export const notifications = pgTable('notifications', {
  id: uuid('id').primaryKey(),              // also the vendor clientRef (idempotency key at the vendor)
  candidateId: uuid('candidate_id').notNull(),
  key: text('key').notNull(),               // e.g. result:rev1, admitcard:v2
  channel: text('channel').notNull(),       // sms | whatsapp
  status: text('status').notNull(),         // queued | sent | delivered | undelivered | failed
  text: text('text').notNull(),
  attempts: integer('attempts').notNull().default(0),
  vendorId: text('vendor_id'),
  fallbackOf: uuid('fallback_of'),
  lastError: text('last_error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  sentAt: timestamp('sent_at', { withTimezone: true }),
  deliveredAt: timestamp('delivered_at', { withTimezone: true }),
}, (t) => [
  // Invariant 9: never the same notification twice on the same channel.
  unique('notification_once_per_channel').on(t.candidateId, t.key, t.channel),
  index('notifications_status_idx').on(t.channel, t.status, t.sentAt),
]);

export const alerts = pgTable('alerts', {
  seq: bigserial('seq', { mode: 'number' }).primaryKey(),
  kind: text('kind').notNull(),
  audience: text('audience').notNull(),
  message: text('message').notNull(),
  data: jsonb('data'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
