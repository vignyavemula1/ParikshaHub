import { pgTable, uuid, text, integer, timestamp, jsonb, primaryKey, index, boolean, bigserial } from 'drizzle-orm/pg-core';
export { outbox, processedMessages } from '../../common/schema.ts';

// Exam service: expected candidates per centre/shift, attendance, scanned sheet
// batches from district hubs, sheet ingestion (OMR) and the human review queue.
export const expected = pgTable('expected', {
  candidateId: uuid('candidate_id').primaryKey(),
  rollNumber: text('roll_number').notNull().unique(),
  centreCode: text('centre_code').notNull(),
  district: text('district').notNull(),
  shift: integer('shift').notNull(),
  allocVersion: integer('alloc_version').notNull(),
});

export const batches = pgTable('batches', {
  hubId: text('hub_id').notNull(),
  batchId: text('batch_id').notNull(),
  manifest: jsonb('manifest').notNull(),       // { serial: sha256 }
  manifestHash: text('manifest_hash').notNull(),
  sheetCount: integer('sheet_count').notNull(),
  status: text('status').notNull(),            // uploading | complete
  createAttempts: integer('create_attempts').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
}, (t) => [primaryKey({ columns: [t.hubId, t.batchId] })]);

export const sheets = pgTable('sheets', {
  serial: text('serial').primaryKey(),         // printed on the physical sheet: same sheet => same serial
  hubId: text('hub_id').notNull(),
  batchId: text('batch_id').notNull(),
  sha256: text('sha256').notNull(),
  objectKey: text('object_key').notNull(),
  status: text('status').notNull(),
  // received -> queued -> corrupt | needs_review | read -> released | awaiting_attendance | absent_flagged | duplicate_conflict | mismatch_flagged
  // released -> withdrawn (attendance later says absent)
  rollNumber: text('roll_number'),
  shift: integer('shift'),
  responses: text('responses').array(),
  issues: text('issues').array(),
  flagReason: text('flag_reason'),
  uploadCount: integer('upload_count').notNull().default(1),
  source: text('source'),                      // omr | manual_review
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  readAt: timestamp('read_at', { withTimezone: true }),
  releasedAt: timestamp('released_at', { withTimezone: true }),
}, (t) => [index('sheets_status_idx').on(t.status), index('sheets_roll_idx').on(t.rollNumber)]);

export const attendance = pgTable('attendance', {
  rollNumber: text('roll_number').primaryKey(),
  status: text('status').notNull(),            // present | absent
  recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull(), // device time: decides order, not arrival time
  deviceSeq: integer('device_seq').notNull(),
  centreCode: text('centre_code').notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
});

export const attendanceLog = pgTable('attendance_log', {
  seq: bigserial('seq', { mode: 'number' }).primaryKey(),
  rollNumber: text('roll_number').notNull(),
  status: text('status').notNull(),
  recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull(),
  deviceSeq: integer('device_seq').notNull(),
  centreCode: text('centre_code').notNull(),
  applied: boolean('applied').notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
});

export const reviews = pgTable('reviews', {
  serial: text('serial').primaryKey(),
  reason: text('reason').notNull(),
  status: text('status').notNull(),            // open | resolved | rejected
  resolvedBy: text('resolved_by'),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const shiftClosures = pgTable('shift_closures', {
  shift: integer('shift').primaryKey(),
  closedAt: timestamp('closed_at', { withTimezone: true }).notNull(),
  readyCount: integer('ready_count').notNull(),
  checksum: text('checksum').notNull(),
  open: boolean('open').notNull().default(false), // reopened because a late sheet arrived
});
