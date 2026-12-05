// The whole broker topology in one place. Every process declares it on start-up
// (declarations are idempotent), so queues always exist with the same arguments.
//
// Exchanges
//   events  (topic)  domain events, routing key "<type>.v<version>"
//   jobs    (topic)  work items for workers, routing key = queue name
// Every work queue Q has:
//   Q.retry.1s / Q.retry.10s / Q.retry.60s  TTL queues that dead-letter back into Q (back-off)
//   Q.dlq                                    messages that keep failing (inspected in Ops)

export interface QueueSpec {
  name: string;
  /** For event subscriptions: routing-key patterns on the events exchange. */
  bindings?: string[];
  /** Bind to the jobs exchange with routing key = name. */
  job?: boolean;
  maxPriority?: number;
  maxAttempts?: number;
}

export const RETRY_TIERS = [
  { suffix: 'retry.1s', ttl: 1_000 },
  { suffix: 'retry.10s', ttl: 10_000 },
  { suffix: 'retry.60s', ttl: 60_000 },
];

export const QUEUES: Record<string, QueueSpec> = {
  // ---- event subscriptions (one queue per consuming service) ----
  registrationEvents: { name: 'registration.events', bindings: ['payment.fee_settled.v1', 'allocation.seat_assigned.v1', 'admitcard.generated.v1'] },
  paymentEvents: { name: 'payment.events', bindings: ['candidate.registered.v1', 'objection.filed.v1', 'objection.decided.v1'] },
  allocationEvents: { name: 'allocation.events', bindings: ['candidate.registered.v1', 'payment.fee_settled.v1'] },
  admitcardEvents: { name: 'admitcard.events', bindings: ['candidate.registered.v2', 'candidate.registered.v1', 'candidate.photo_updated.v1', 'allocation.seat_assigned.v1'] },
  examEvents: { name: 'exam.events', bindings: ['allocation.seat_assigned.v1'] },
  evaluationEvents: { name: 'evaluation.events', bindings: ['scan.sheet_ready.v1', 'scan.sheet_withdrawn.v1', 'scan.shift_closed.v1', 'payment.objection_paid.v1', 'scan.scanning_reopened.v1'] },
  resultEvents: { name: 'result.events', bindings: ['candidate.registered.v2', 'candidate.registered.v1', 'evaluation.scores_batch.v1', 'evaluation.run_completed.v1'] },
  notificationEvents: { name: 'notification.events', bindings: ['candidate.registered.v2', 'candidate.registered.v1', 'admitcard.generated.v1', 'result.revision_published.v1', 'result.candidates_affected.v1', 'scan.sheet_corrupt.v1'] },
  queryEvents: { name: 'query.events', bindings: ['admitcard.#', 'result.revision_staged.v1', 'result.revision_entries.v1', 'result.revision_scheduled.v1', 'result.revision_published.v1', 'allocation.seat_assigned.v1'] },
  auditEvents: { name: 'audit.events', bindings: ['#'] },

  // ---- work queues ----
  allocationRun: { name: 'allocation.run', job: true, maxAttempts: 3 },
  admitcardGenerate: { name: 'admitcard.generate', job: true, maxPriority: 10, maxAttempts: 5 },
  sheetIngest: { name: 'scan.ingest', job: true, maxAttempts: 5 },
  scoringTasks: { name: 'evaluation.scoring', job: true, maxAttempts: 5 },
  scoringFinalise: { name: 'evaluation.finalise', job: true, maxAttempts: 5 },
  notifySms: { name: 'notify.sms', job: true, maxAttempts: 6 },
  notifyWhatsapp: { name: 'notify.whatsapp', job: true, maxAttempts: 6 },
  auditJobs: { name: 'audit.jobs', maxAttempts: 3 },
};
