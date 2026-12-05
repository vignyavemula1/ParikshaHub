# Event and queue catalogue

All messages go through RabbitMQ. Source of truth: `src/common/topology.ts` (queues and bindings) and `src/common/events.ts` (envelope, versions, upcasters).

## Envelope (every event and job)

```json
{
  "id": "uuid",                // unique message id: consumers deduplicate on it
  "type": "payment.fee_settled",
  "version": 1,                // schema version of data
  "occurredAt": "ISO-8601",    // platform clock (injectable)
  "traceId": "uuid",           // same id across every request, event and job it caused
  "producer": "payment",
  "key": "candidate-uuid",     // business key (debugging / ordering)
  "data": { }
}
```

AMQP properties: `persistent`, `messageId = id`, header `x-trace-id`, and `priority` on jobs.

## Exchanges and routing

| Exchange | Type | Routing key | Use |
|---|---|---|---|
| `events` | topic | `<type>.v<version>`, e.g. `allocation.seat_assigned.v1` | domain events (pub/sub) |
| `jobs` | topic | queue name, e.g. `admitcard.generate` | work for a worker pool (competing consumers) |

Every queue `Q` also has `Q.retry.1s`, `Q.retry.10s` and `Q.retry.60s`: TTL queues that dead-letter back into `Q`. There is also `Q.dlq` for messages that kept failing.

**Retry rule (all consumers):**
- A handler throws: the message is republished to the next retry tier (1 s, then 10 s, then 60 s) with header `x-attempt+1`, then acknowledged.
- When `x-attempt ≥ maxAttempts`, or the error is a `PermanentError` (bad data), the message goes to `Q.dlq` with `x-error`.
- Nothing is dropped silently. Ops → Queues shows retry and DLQ depths, and **Replay** moves DLQ messages back.
- A process that loses its broker connection exits and is restarted. Its unacknowledged messages return to the queue.

**Delivery guarantees:** producers write events through a transactional **outbox** (published with confirms after commit), so delivery is **at least once**. Consumers record `(consumer, message_id)` in an **inbox** table in the same transaction as their effects, so the effect is **exactly once**. Version fields (`version` of a seat, `photoVersion` and so on) guard against late or out-of-order messages.

## Events

| Event | Ver | Producer | Consumers | Data (main fields) |
|---|---|---|---|---|
| `candidate.registered` | **2** | registration | admitcard, result, notification | candidateId, rollNumber, fullName, dob, contact{phone, whatsapp, preferredChannel}, districtPrefs[3], needsGroundFloor, needsScribe, feeWaiver, deptCode, appliedAt, photoKey, photoVersion, seedPrepaid |
| `candidate.registered` | **1** | registration (dual publish), legacy producers | payment, allocation (v1 consumers); v2 consumers upcast it | candidateId, rollNumber, **name**, **phone**, dob, … (same, flat) |
| `candidate.photo_updated` | 1 | registration | admitcard | candidateId, photoKey, photoVersion |
| `payment.fee_settled` | 1 | payment | registration, allocation | candidateId, paymentId, waived, amount |
| `payment.objection_paid` | 1 | payment | evaluation | objectionId, candidateId, paymentId, amount |
| `payment.refund_completed` | 1 | payment | audit | refundId, refundKey, candidateId, amount, reason |
| `allocation.seat_assigned` | 1 | allocation (worker) | registration, admitcard, exam, query | candidateId, rollNumber, centreCode, centreName, district, shift, seatNo, groundFloor, scribe, outsidePreference, examAt, **version**, reason (`allocation`, `centre_cancelled`, `late_applicant`), runId |
| `allocation.run_completed` | 1 | allocation | audit | runId, kind, outputHash, allocated, unallocated, changed |
| `admitcard.queued` | 1 | admitcard | query | candidateId, version, priority, seq, reason |
| `admitcard.generated` | 1 | admitcard (worker) | registration, notification, query | candidateId, version, token, objectKey, rollNumber, centre…, shift, seatNo, examAt, photoVersion |
| `admitcard.revoked` | 1 | admitcard | query | candidateId, version, token, reason |
| `scan.batch_completed` | 1 | exam | audit | hubId, batchId, sheets |
| `scan.sheet_ready` | 1 | exam (worker / review / attendance) | evaluation | serial, candidateId, rollNumber, shift, responses[150], imageKey, imageSha256, source |
| `scan.sheet_withdrawn` | 1 | exam | evaluation | serial, candidateId, rollNumber, shift, reason |
| `scan.sheet_flagged` | 1 | exam | audit | serial, rollNumber, reason |
| `scan.sheet_needs_review` | 1 | exam (worker) | audit | serial, issues[] |
| `scan.sheet_corrupt` | 1 | exam (worker) | notification (alert), audit | serial, hubId, batchId, reason |
| `scan.shift_closed` | 1 | exam | evaluation | shift, readyCount, checksum, serials[] |
| `scan.scanning_reopened` | 1 | exam | evaluation | shift, serial |
| `objection.filed` | 1 | evaluation | payment | objectionId, candidateId, shift, questions[], keyVersion |
| `objection.decided` | 1 | evaluation | payment | objectionId, candidateId, shift, upheldQuestions[], rejectedQuestions[], refundAmount |
| `evaluation.key_published` | 1 | evaluation | audit | shift, version, status, changedQuestions[] |
| `evaluation.run_started` | 1 | evaluation | audit | runId, kind, final, keyVersions, sheets, tasks, reason |
| `evaluation.scores_batch` | 1 | evaluation (worker) | result, audit (history for rebuild) | runId, batch, batches, entries[≤500]: {candidateId, rollNumber, serial, imageKey, imageSha256, shift, raw, correct, wrong, blank, multi, dropped, normalised, keyVersion, normVersionId, runId, explanation} |
| `evaluation.run_completed` | 1 | evaluation (worker) | result | runId, kind, final, keyVersions, normVersionId, total, batches, checksum, reason, previousRunId, normalisation |
| `result.revision_staged` | 1 | result | query | revision, runId, reason, total, checksum, previous |
| `result.revision_entries` | 1 | result | query | revision, batch, entries[≤500] (public entry, incl. DOB for lookup verification; never returned to clients) |
| `result.revision_scheduled` | 1 | result | query | revision, publishAt (minute), reason |
| `result.revision_published` | 1 | result | query, notification | revision, previous, reason, publishAt, total, checksum |
| `result.candidates_affected` | 1 | result | notification | revision, kind (`initial` / `correction`), reason, candidateIds[≤2000] |
| `result.department_notified` | 1 | result (worker) | audit | deliveryId, department, revision, ack, attempts |

Every event is also stored by **audit** (queue `audit.events`, bound to `#`). This is the platform's history, used for trace lookup and to rebuild read models and merit lists.

## Work queues (jobs)

| Queue | Producer | Worker | Priority | Max attempts | Message | Idempotency |
|---|---|---|---|---|---|---|
| `allocation.run` | allocation | allocation-worker (prefetch 1) | n/a | 3 | {runId, kind} | run status; whole run is one transaction; deterministic |
| `admitcard.generate` | admitcard | admitcard-worker ×N | **x-max-priority 10**: bulk 1, new seat 5, reissue 9 | 5 | {candidateId, version} | skips non-pending cards; deterministic object key; conditional `pending → generated` |
| `scan.ingest` | exam | ingest-worker ×N | n/a | 5 | {serial} | skips non-`queued` sheets; corrupt → isolated, not retried |
| `evaluation.scoring` | evaluation | scoring-worker ×N | n/a | 5 | {runId, chunk} | task row locked; chunk + task-done + counter in one transaction; `PK(run_id, serial)` |
| `evaluation.finalise` | evaluation (last chunk) | scoring-worker | n/a | 5 | {runId} | run status must be `scoring`; one transaction |
| `notify.sms` | notification | notification-worker ×N | n/a | 6 | {notificationId} | row must be `queued`; vendor `clientRef` = notification id; shared 95/s token bucket |
| `notify.whatsapp` | notification | notification-worker ×N | n/a | 6 | {notificationId} | same, 900/s |

All jobs also go to `audit.jobs` (bound to `#` on `jobs`), so a trace shows jobs as well as events.

Department deliveries do **not** use a queue. A department may be down for a day, and per-row scheduled retries with exponential back-off (2 s → 15 min cap, forever) are clearer in a table (`department_deliveries`, claimed with `FOR UPDATE SKIP LOCKED` by any number of department workers).

## Versioning rules (scenario 17)

1. A breaking change gets a new version, with its own routing key (`.v2`).
2. During migration the producer **publishes both** v2 and the downcast v1 (`downcastCandidateRegistered`).
3. Old consumers keep binding to `.v1` and never see v2. New consumers bind to **both** and run v1 messages through the **upcaster** (`upcast()`), which covers old producers still running and replay of old history.
4. Consumers ignore fields they don't know (tolerant reader) and versions they don't bind to.
5. When every consumer is on v2, stop publishing v1. Upcasters stay for history replay.

## How a department verifies a notification

Each POST to a department endpoint carries:

```
x-ph-delivery-id: <uuid>                       idempotency key: store it; ignore repeats
x-ph-signature:   t=<unix ms>,v1=<hex>
content-type:     application/json
```

`v1 = HMAC-SHA256(department_secret, "<t>.<raw request body>")`, as lowercase hex.

The department must:
1. recompute v1 over the **raw** body bytes and compare it in constant time;
2. reject the request if `|now − t| > 5 minutes` (replay protection);
3. return `2xx` with `{"ack": "<its own reference>"}` only after storing the payload. Anything else is retried (2 s, 4 s, 8 s … capped at 15 min) until acknowledged.

Body:

```json
{ "deliveryId": "uuid", "type": "selection.published | selection.revised", "department": "DEP03",
  "revision": 2, "previousRevision": 1, "reason": "Shift 2 normalisation corrected…",
  "selected": [{ "rollNumber": "26000042", "name": "…", "rank": 7, "normalised": 112.4 }],
  "added": ["26000099"], "removed": ["26000017"] }
```

A department can also **pull** everything sent to it (after its own outage) with `GET /api/results/departments/me/notifications?after=<seq>`. The reference verifier is `src/simulators/departments.ts`.
