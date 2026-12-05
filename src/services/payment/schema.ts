import { pgTable, uuid, text, boolean, integer, timestamp, jsonb, index, uniqueIndex, bigserial } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
export { outbox, processedMessages } from '../../common/schema.ts';

// Payment service owns all money movement: exam fees, waivers, objection fees, refunds.
export const feeAccounts = pgTable('fee_accounts', {
  candidateId: uuid('candidate_id').primaryKey(),
  feeWaiver: boolean('fee_waiver').notNull(),
  registeredAt: timestamp('registered_at', { withTimezone: true }).notNull().defaultNow(),
});

export const payments = pgTable('payments', {
  id: uuid('id').primaryKey(),               // also the gateway order ID (idempotency key at the gateway)
  candidateId: uuid('candidate_id').notNull(),
  purpose: text('purpose').notNull(),        // exam_fee | objection
  purposeRef: text('purpose_ref').notNull(), // 'exam_fee' or the objection ID
  amount: integer('amount').notNull(),       // rupees
  status: text('status').notNull(),          // created | pending | unknown | success | failed | waived | duplicate
  gatewayTxnId: text('gateway_txn_id'),
  needsReview: boolean('needs_review').notNull().default(false),
  reviewNote: text('review_note'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  settledAt: timestamp('settled_at', { withTimezone: true }),
}, (t) => [
  // Invariant 1, enforced by the database: at most one successful (or waived) payment per purpose.
  uniqueIndex('payments_one_success').on(t.candidateId, t.purpose, t.purposeRef).where(sql`status in ('success','waived')`),
  // At most one attempt in flight: no second order while the first one's outcome is unknown.
  uniqueIndex('payments_one_inflight').on(t.candidateId, t.purpose, t.purposeRef).where(sql`status in ('created','pending','unknown')`),
  index('payments_status_idx').on(t.status, t.updatedAt),
]);

// Every signal we received about a payment (create response, callbacks, status queries).
export const paymentSignals = pgTable('payment_signals', {
  seq: bigserial('seq', { mode: 'number' }).primaryKey(),
  paymentId: uuid('payment_id').notNull(),
  source: text('source').notNull(),   // create | callback | status_query
  reported: text('reported').notNull(),
  effect: text('effect').notNull(),   // applied | ignored_duplicate | conflict | ...
  raw: jsonb('raw'),
  at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index('signals_payment_idx').on(t.paymentId)]);

export const objectionCharges = pgTable('objection_charges', {
  objectionId: uuid('objection_id').primaryKey(),
  candidateId: uuid('candidate_id').notNull(),
  questions: integer('questions').notNull(),
  amount: integer('amount').notNull(),
  status: text('status').notNull(), // awaiting_payment | paid | decided
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const refunds = pgTable('refunds', {
  id: uuid('id').primaryKey(),
  refundKey: text('refund_key').notNull().unique(), // 'objection:<id>' | 'duplicate:<paymentId>' -> exactly once
  paymentId: uuid('payment_id').notNull(),
  candidateId: uuid('candidate_id').notNull(),
  amount: integer('amount').notNull(),
  reason: text('reason').notNull(),
  status: text('status').notNull(), // pending | succeeded
  attempts: integer('attempts').notNull().default(0),
  lastError: text('last_error'),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
}, (t) => [index('refunds_due_idx').on(t.status, t.nextAttemptAt)]);
