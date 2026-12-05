import { pgTable, uuid, text, boolean, integer, timestamp, jsonb, primaryKey, uniqueIndex, index, bigserial } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
export { outbox, processedMessages } from '../../common/schema.ts';

// Admit card service: its own projections of candidates and seats, and every
// admit card version ever issued.
export const candidateProj = pgTable('candidate_proj', {
  candidateId: uuid('candidate_id').primaryKey(),
  rollNumber: text('roll_number').notNull(),
  fullName: text('full_name').notNull(),
  dob: text('dob').notNull(),
  photoKey: text('photo_key'),
  photoVersion: integer('photo_version').notNull().default(0),
});

export const seatProj = pgTable('seat_proj', {
  candidateId: uuid('candidate_id').primaryKey(),
  centreCode: text('centre_code').notNull(),
  centreName: text('centre_name').notNull(),
  district: text('district').notNull(),
  shift: integer('shift').notNull(),
  seatNo: integer('seat_no').notNull(),
  groundFloor: boolean('ground_floor').notNull(),
  scribe: boolean('scribe').notNull(),
  examAt: text('exam_at').notNull(),
  allocVersion: integer('alloc_version').notNull(),
});

export const admitCards = pgTable('admit_cards', {
  candidateId: uuid('candidate_id').notNull(),
  version: integer('version').notNull(),
  status: text('status').notNull(),   // pending | generated | revoked
  priority: integer('priority').notNull(),
  token: uuid('token').notNull().unique(), // opaque QR token: carries no personal data
  objectKey: text('object_key'),
  snapshot: jsonb('snapshot').notNull(),  // exactly what the card was generated from (photo version, seat, name)
  reason: text('reason').notNull(),
  seq: bigserial('seq', { mode: 'number' }),
  queuedAt: timestamp('queued_at', { withTimezone: true }).notNull(),
  generatedAt: timestamp('generated_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  revokeReason: text('revoke_reason'),
  attempts: integer('attempts').notNull().default(0),
}, (t) => [
  primaryKey({ columns: [t.candidateId, t.version] }),
  // Invariant 8 support: at most one live card (pending or generated) per candidate.
  uniqueIndex('admit_cards_one_live').on(t.candidateId).where(sql`status in ('pending','generated')`),
  index('admit_cards_status_idx').on(t.status),
]);

export const settings = pgTable('settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
});
