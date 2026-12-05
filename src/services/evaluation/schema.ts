import { pgTable, uuid, text, integer, timestamp, jsonb, primaryKey, index, boolean, numeric, serial, unique } from 'drizzle-orm/pg-core';
export { outbox, processedMessages } from '../../common/schema.ts';

// Evaluation service: answer keys (versioned data), objections, scoring runs,
// normalisation versions and per-sheet marks with full lineage.
export const answerKeys = pgTable('answer_keys', {
  shift: integer('shift').notNull(),
  version: integer('version').notNull(),
  status: text('status').notNull(),          // provisional | final
  answers: jsonb('answers').notNull(),       // [{ q, correct: ['B'], dropped: false }]
  note: text('note'),
  publishedBy: text('published_by'),
  publishedAt: timestamp('published_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.shift, t.version] })]);

export const questionDecisions = pgTable('question_decisions', {
  shift: integer('shift').notNull(),
  question: integer('question').notNull(),   // 1-based
  baseVersion: integer('base_version').notNull(),
  decision: text('decision').notNull(),      // upheld | rejected
  newCorrect: text('new_correct').array(),
  dropped: boolean('dropped').notNull().default(false),
  note: text('note'),
  decidedBy: text('decided_by'),
  decidedAt: timestamp('decided_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.shift, t.question, t.baseVersion] })]);

export const evalSheets = pgTable('eval_sheets', {
  serial: text('serial').primaryKey(),
  candidateId: uuid('candidate_id').notNull(),
  rollNumber: text('roll_number').notNull(),
  shift: integer('shift').notNull(),
  responses: text('responses').array().notNull(),
  imageKey: text('image_key').notNull(),
  imageSha256: text('image_sha256').notNull(),
  source: text('source'),
  status: text('status').notNull(),          // active | withdrawn
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index('eval_sheets_shift_idx').on(t.shift, t.status)]);

export const shiftStatus = pgTable('shift_status', {
  shift: integer('shift').primaryKey(),
  closed: boolean('closed').notNull().default(false),
  readyCount: integer('ready_count'),
  checksum: text('checksum'),
  generation: integer('generation').notNull().default(0), // bumped on every sheet change
});

export const runs = pgTable('runs', {
  id: uuid('id').primaryKey(),
  number: serial('number').unique(),
  kind: text('kind').notNull(),              // score | renormalise
  status: text('status').notNull(),          // scoring | normalising | completed | failed | superseded
  final: boolean('final').notNull(),         // all shifts closed + final keys at creation
  keyVersions: jsonb('key_versions').notNull(),
  generations: jsonb('generations').notNull(),
  baseRunId: uuid('base_run_id'),
  reason: text('reason').notNull(),
  sheetCount: integer('sheet_count').notNull(),
  totalTasks: integer('total_tasks').notNull(),
  doneTasks: integer('done_tasks').notNull().default(0),
  normVersionId: integer('norm_version_id'),
  error: text('error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
});

export const runTasks = pgTable('run_tasks', {
  runId: uuid('run_id').notNull(),
  chunk: integer('chunk').notNull(),
  serials: text('serials').array().notNull(),
  status: text('status').notNull(),          // pending | done
  doneBy: text('done_by'),
  doneAt: timestamp('done_at', { withTimezone: true }),
}, (t) => [primaryKey({ columns: [t.runId, t.chunk] })]);

// One row per (run, sheet): a sheet can never be scored twice within a run (invariant 4).
export const scores = pgTable('scores', {
  runId: uuid('run_id').notNull(),
  serial: text('serial').notNull(),
  candidateId: uuid('candidate_id').notNull(),
  rollNumber: text('roll_number').notNull(),
  shift: integer('shift').notNull(),
  keyVersion: integer('key_version').notNull(),
  raw: numeric('raw', { precision: 7, scale: 2 }).notNull(),
  correct: integer('correct').notNull(),
  wrong: integer('wrong').notNull(),
  blank: integer('blank').notNull(),
  multi: integer('multi').notNull(),
  droppedAwarded: integer('dropped_awarded').notNull(),
  outcomes: text('outcomes').notNull(),     // per question: C correct, W wrong, B blank, M multiple, D dropped
  scoredBy: text('scored_by'),
}, (t) => [primaryKey({ columns: [t.runId, t.serial] })]);

export const normalisationVersions = pgTable('normalisation_versions', {
  id: serial('id').primaryKey(),
  runId: uuid('run_id').notNull().unique(),
  method: text('method').notNull(),
  params: jsonb('params').notNull(),        // { shifts: {1: {mean, sd, n}}, overall: {mean, sd, n} }
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const marks = pgTable('marks', {
  runId: uuid('run_id').notNull(),
  serial: text('serial').notNull(),
  candidateId: uuid('candidate_id').notNull(),
  normalised: numeric('normalised', { precision: 8, scale: 2 }).notNull(),
  explanation: jsonb('explanation'),
}, (t) => [primaryKey({ columns: [t.runId, t.serial] })]);

export const objections = pgTable('objections', {
  id: uuid('id').primaryKey(),
  candidateId: uuid('candidate_id').notNull(),
  shift: integer('shift').notNull(),
  keyVersion: integer('key_version').notNull(),
  questions: integer('questions').array().notNull(),
  comment: text('comment'),
  status: text('status').notNull(),          // awaiting_payment | paid | decided | lapsed
  upheld: integer('upheld').array(),
  refundAmount: integer('refund_amount'),
  filedAt: timestamp('filed_at', { withTimezone: true }).notNull(),
  paidAt: timestamp('paid_at', { withTimezone: true }),
  decidedAt: timestamp('decided_at', { withTimezone: true }),
}, (t) => [index('objections_shift_idx').on(t.shift, t.status)]);

export const objectionQuestions = pgTable('objection_questions', {
  objectionId: uuid('objection_id').notNull(),
  candidateId: uuid('candidate_id').notNull(),
  shift: integer('shift').notNull(),
  question: integer('question').notNull(),
}, (t) => [unique('objection_q_unique').on(t.candidateId, t.shift, t.question)]);
