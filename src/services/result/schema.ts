import { pgTable, uuid, text, integer, timestamp, jsonb, primaryKey, index, boolean, serial, bigserial, unique } from 'drizzle-orm/pg-core';
export { outbox, processedMessages } from '../../common/schema.ts';

// Result service: merit lists, numbered result revisions, publication schedule,
// and signed notifications to recruiting departments.
export const candidates = pgTable('candidates', {
  candidateId: uuid('candidate_id').primaryKey(),
  rollNumber: text('roll_number').notNull(),
  fullName: text('full_name').notNull(),
  dob: text('dob').notNull(),
  deptCode: text('dept_code').notNull(),
});

export const departments = pgTable('departments', {
  code: text('code').primaryKey(),
  name: text('name').notNull(),
  vacancies: integer('vacancies').notNull(),
  endpointUrl: text('endpoint_url').notNull(),
});

export const runsSeen = pgTable('runs_seen', {
  runId: uuid('run_id').primaryKey(),
  final: boolean('final'),
  total: integer('total'),
  batches: integer('batches'),
  checksum: text('checksum'),
  reason: text('reason'),
  completed: jsonb('completed'),
  receivedBatches: integer('received_batches').array().notNull().default([]),
  revision: integer('revision'),
});

export const runScores = pgTable('run_scores', {
  runId: uuid('run_id').notNull(),
  candidateId: uuid('candidate_id').notNull(),
  entry: jsonb('entry').notNull(),
}, (t) => [primaryKey({ columns: [t.runId, t.candidateId] })]);

export const revisions = pgTable('revisions', {
  number: serial('number').primaryKey(),
  runId: uuid('run_id').notNull().unique(),
  status: text('status').notNull(),     // draft | scheduled | published | superseded
  reason: text('reason').notNull(),
  total: integer('total').notNull(),
  checksum: text('checksum').notNull(), // checksum of the merit list (rank, roll, marks, selection)
  previous: integer('previous'),
  publishAt: timestamp('publish_at', { withTimezone: true }),
  publishedAt: timestamp('published_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const revisionEntries = pgTable('revision_entries', {
  revision: integer('revision').notNull(),
  candidateId: uuid('candidate_id').notNull(),
  rollNumber: text('roll_number').notNull(),
  rank: integer('rank').notNull(),
  selectedDept: text('selected_dept'),
  entry: jsonb('entry').notNull(),
}, (t) => [primaryKey({ columns: [t.revision, t.candidateId] }), index('revision_entries_rank').on(t.revision, t.rank)]);

export const departmentDeliveries = pgTable('department_deliveries', {
  id: uuid('id').primaryKey(),
  seq: bigserial('seq', { mode: 'number' }),
  deptCode: text('dept_code').notNull(),
  revision: integer('revision').notNull(),
  payload: jsonb('payload').notNull(),
  status: text('status').notNull(),     // pending | delivered
  attempts: integer('attempts').notNull().default(0),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull(),
  lastError: text('last_error'),
  ack: text('ack'),
  deliveredAt: timestamp('delivered_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [unique('dept_delivery_once').on(t.deptCode, t.revision), index('dept_delivery_due').on(t.status, t.nextAttemptAt)]);
