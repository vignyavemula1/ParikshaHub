import { pgTable, uuid, text, boolean, integer, timestamp, unique, index, jsonb } from 'drizzle-orm/pg-core';
export { outbox, processedMessages } from '../../common/schema.ts';

// Allocation service owns centres, shifts, applicant preferences and seats.
export const centres = pgTable('centres', {
  code: text('code').primaryKey(),
  district: text('district').notNull(),
  name: text('name').notNull(),
  cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
  cancelReason: text('cancel_reason'),
});

export const centreShifts = pgTable('centre_shifts', {
  id: text('id').primaryKey(), // `${centreCode}:${shift}`
  centreCode: text('centre_code').notNull(),
  district: text('district').notNull(),
  shift: integer('shift').notNull(),
  capacity: integer('capacity').notNull(),
  groundFloor: integer('ground_floor').notNull(),
  scribeSlots: integer('scribe_slots').notNull(),
  cancelled: boolean('cancelled').notNull().default(false),
});

// Projection of candidate data this service needs (from candidate.registered.v1 + payment.fee_settled).
export const applicants = pgTable('applicants', {
  candidateId: uuid('candidate_id').primaryKey(),
  rollNumber: text('roll_number'),
  appliedAt: timestamp('applied_at', { withTimezone: true }),
  prefs: text('prefs').array(),
  needsGroundFloor: boolean('needs_ground_floor').notNull().default(false),
  needsScribe: boolean('needs_scribe').notNull().default(false),
  registered: boolean('registered').notNull().default(false),
  feeSettled: boolean('fee_settled').notNull().default(false),
});

export const allocations = pgTable('allocations', {
  candidateId: uuid('candidate_id').primaryKey(),      // invariant 3: one seat per candidate
  centreShiftId: text('centre_shift_id').notNull(),
  seatNo: integer('seat_no').notNull(),
  groundFloor: boolean('ground_floor').notNull(),
  scribe: boolean('scribe').notNull().default(false),
  outsidePreference: boolean('outside_preference').notNull().default(false),
  version: integer('version').notNull(),
  runId: uuid('run_id').notNull(),
  reason: text('reason').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [unique('allocations_seat_unique').on(t.centreShiftId, t.seatNo), index('allocations_slot_idx').on(t.centreShiftId)]);

export const allocationRuns = pgTable('allocation_runs', {
  id: uuid('id').primaryKey(),
  kind: text('kind').notNull(),     // full | incremental | cancel_centre
  status: text('status').notNull(), // queued | running | completed | failed
  params: jsonb('params'),
  inputHash: text('input_hash'),
  outputHash: text('output_hash'),
  applicants: integer('applicants'),
  allocated: integer('allocated'),
  unallocated: integer('unallocated'),
  changed: integer('changed'),
  unallocatedSample: jsonb('unallocated_sample'),
  error: text('error'),
  requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
  startedAt: timestamp('started_at', { withTimezone: true }),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
});
