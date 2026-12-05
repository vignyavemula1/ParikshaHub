# ParikshaHub: solution document

ParikshaHub runs the Saptagiri State Recruitment Board exam from application to final selection. This document covers:

- the requirements derived from the brief;
- the conflicts and open questions, and what was decided;
- the architecture, with service and worker boundaries;
- key decisions as short records;
- the scenario coverage table;
- known limitations;
- where AI was used and how its output was checked.

Related documents: [events.md](events.md) (every event and queue), [openapi.yaml](openapi.yaml) (every public and department endpoint) and [operations.md](operations.md) (deployment, admit-card release, result day, cost).

---

## 1. What was built

| Piece | What it is |
|---|---|
| 10 services + gateway | registration, payment, allocation, admitcard, exam, evaluation, result, notification, query (read side), audit/ops, behind an API gateway |
| 6 kinds of worker | allocation, admit-card generation, sheet ingestion (OMR), scoring/normalisation, department delivery, notification sending. Each scales on its own |
| Broker | RabbitMQ: a topic exchange for events, a topic exchange for jobs, per-queue retry tiers (1 s / 10 s / 60 s) and a dead-letter queue (DLQ) per queue |
| Data | PostgreSQL with one database per service (Drizzle ORM + generated SQL migrations); Redis (read models, clock, rate limits, fault switches); MinIO/S3 (photos, sheet images, admit-card PDFs) |
| Simulators | payment gateway, SMS vendor, WhatsApp vendor, 40 department endpoints, district scanning hubs. Each has fault switches |
| Scenario runner | `npm run scenario -- <n|all>`: runs any of the 18 scenarios end to end from a seed, injects the faults, then checks every invariant |
| Tests | unit tests; property tests (pure, plus live random action sequences against the running system); every scenario as a vitest test; a load test |
| Web app | React + Vite: public site, candidate portal, and a staff console with role-based navigation |

---

## 2. Requirements derived from the brief

The brief gives facts, quotes and invariants rather than requirements. These are the requirements derived from them (**R#**). Each points to where it is enforced.

**Application and fees**
- R1. A candidate registers with three distinct district preferences, one department and accessibility needs. Application time is recorded and decides priority. *(registration)*
- R2. The ₹500 fee is charged at most once per applicant. This holds even when the gateway times out, sends duplicate or late callbacks, or its status API and callbacks disagree. Eligible applicants get a full waiver. *(payment: partial unique indexes, state machine, reconciler)*
- R3. Objections cost ₹100 per question. Only paid objections are reviewed. Each upheld question is refunded exactly once, even if the decision is delivered many times. *(evaluation + payment: `refund_key` unique)*

**Allocation**
- R4. Seats are allocated by district preference, then by application time. The allocation is deterministic: the same data always gives the same seats. *(pure allocator + output hash)*
- R5. No centre-shift ever has more candidates than seats. Each candidate holds exactly one seat. *(DB trigger + unique constraints; independent checker)*
- R6. Accessibility needs are always met: ground floor, plus a scribe where needed. A candidate is never seated upstairs to "fit". *(allocator + trigger)*
- R7. When a centre cancels, only its candidates move. Their admit cards are reissued with priority, old cards become invalid, and each is notified once. *(incremental placement, reissue, notification dedupe)*

**Admit cards**
- R8. There is one PDF per candidate, with photo, centre, shift, seat and a QR code anyone can check. The QR check shows no personal data. *(admitcard worker + query read model)*
- R9. Bulk generation runs in the background, with no gaps and no duplicates even if workers crash. *(idempotent jobs, deterministic object keys, conditional updates)*
- R10. A photo or seat change regenerates only that card, ahead of the bulk run. The old card shows as invalid everywhere. *(RabbitMQ priority queue; revocation events)*
- R11. Candidates can always see where their card is (queue position, estimate), even while 9 lakh are generating. *(Redis sorted set in the query service)*

**Scanning and scoring**
- R12. Hub uploads are resumable and idempotent: a broken upload resumes, a batch uploaded twice stores nothing twice, and a sheet is never lost or scored twice. *(manifest + per-sheet PUT + serial primary key)*
- R13. Unreadable sheets go to a human review queue. Readable sheets are not held back. *(ingest worker; provisional runs)*
- R14. A corrupt image is isolated, does not block the queue, and someone is told. *(corrupt → alert, no retry)*
- R15. Attendance may arrive late and out of order. A sheet for an absent candidate is flagged, not scored. *(last-writer-wins on device time; held sheets)*
- R16. Scoring rules: +1 correct, −0.25 wrong, 0 blank. A dropped question gives everyone +1, and a question with several correct answers accepts any of them. Answer keys are versioned data. *(scoring.ts; answer_keys table)*
- R17. Normalisation uses the brief's formula, rounded to 2 dp, as a versioned record of its parameters. Every mark traces to its sheet image, key version and normalisation version. *(normalisation_versions; marks lineage check)*
- R18. A revised key changes or drops questions. All sheets of all shifts are rescored, normalisation is recomputed, and each candidate can see why their marks changed. *(scoring runs over all shifts; per-question explanation)*

**Results**
- R19. A result is published only from a run where every shift is closed, every released sheet is scored and every key is final. *(final readiness gate)*
- R20. The result goes live at the announced minute, for everyone at once, and not a second before. It is pre-staged and gated by the platform clock. *(query service)*
- R21. Lookups survive a 20-lakh/hour peak and keep working with the scoring and result services stopped. *(query service + Redis only)*
- R22. A correction is a new numbered revision with a reason, visible to candidates (history) and to affected departments. *(revisions table; department deliveries)*
- R23. The merit list is rebuildable from history and matches the published one exactly. *(audit event store + checksum)*

**Notifications and departments**
- R24. Every candidate is notified of their result on at least one channel, never twice on the same channel. The SMS vendor's 100/s limit and silent 2% drops are handled. *(unique (candidate, key, channel); DLR timeout fallback; shared rate limiter)*
- R25. Departments get signed notifications of their selections, and of any change, even after a day of downtime. *(outbox-style delivery table, retries forever, pull/replay endpoint)*

**Platform**
- R26. Services own their data and talk through events. A service's state and the events it announces can never disagree, even across a crash. *(transactional outbox in every service)*
- R27. Consumers cope with messages that are duplicated, late, out of order, or in an older or newer shape. *(inbox table; version guards; upcasters; dual publishing)*
- R28. Time is injectable, and every request, job and event is traceable from one ID. *(clock offset in Redis; `x-trace-id` through HTTP, outbox, events, jobs, logs; audit trace view)*
- R29. One command starts everything, any worker can be scaled or killed, and tests, scenarios and a load test run the same way. *(docker compose)*

---

## 3. Conflicts and open questions, and what was decided

| # | Conflict / open question | Decision |
|---|---|---|
| C1 | **"9 lakh notifications within 30 minutes"** vs an **SMS vendor limited to 100/s**. 9 lakh ÷ 100/s = 2.5 hours. | SMS alone cannot meet the target. **WhatsApp (faster, costlier) is the primary channel for candidates who opted in; SMS for the rest.** Whichever channel fails to confirm falls back to the other. The policy is a runtime switch (`notification.primary`). At 60% opt-in, WhatsApp handles 5.4 lakh at ~900/s (10 min) and SMS 3.6 lakh at 100/s (60 min). That is still 60 min, so meeting 30 min needs a second SMS route (≥200/s combined). This is documented as a cost decision for the board in operations.md. |
| C2 | **"Allocate by preference, then application time"** vs **"accessibility needs must be met"**. Strict time order can fill ground floors before an earlier-registered wheelchair user is reached. | **Two passes**: accessibility candidates first (in application-time order, ground-floor seats only), then everyone else in application-time order. General candidates use upper-floor seats first and take ground-floor seats only when those run out. |
| C3 | **"Running it again gives exactly the same result"** vs **a centre cancels 3 days before**. A full re-run after a cancellation would legitimately move many people. | Determinism means the same **input data** gives the same output, and this is property-tested. After a cancellation, only that centre's candidates are placed into free seats (incremental), and nobody else moves. A full re-run after a cancellation is refused unless explicitly forced. |
| C4 | **"Every candidate holds exactly one seat"** when all three preferred districts are full. | They are seated in the emptiest centre anywhere and flagged `outsidePreference`. This is visible to them and counted on the dashboard. A seat beats no seat. If no seat exists at all, the run reports it and capacity must be added. |
| C5 | **"Rest of scoring does not wait for review… unless it must. Decide when it must."** | Readable sheets are scored immediately (provisional runs). **It must wait for normalisation and publication**: the shift mean and SD need every sheet of the shift, and invariant 6 needs all sheets scored. Scanning cannot close while any sheet is being read, held for attendance, under review or corrupt. |
| C6 | **Callback and status query disagree.** | A verified success (signed callback or status API) is final. A later "failed" never reverses it: it is flagged for finance review. If the gateway says "failed" and money later moves anyway while another payment succeeded, the second charge is **automatically refunded**, so the net charge is still one. While an attempt's outcome is unknown, **no new order can be created**: the candidate is told not to pay again, and the reconciler asks the gateway. |
| C7 | **"Published result never wrong"** vs **corrections happen**. | A correction never edits a published revision. It is a new numbered revision with a reason. Candidates see every revision and a per-question explanation; departments whose lists changed get a signed notification. |
| C8 | **Exact-minute publication for everyone** with many servers. | The revision is staged in the read model in advance, and visibility is a pure function of `clock.now() ≥ publishAt` on a minute boundary. No "flip" job has to run on time. |
| C9 | **Two bubbles marked on one question.** The brief says nothing. | Treated as an invalid response and scored **as wrong (−0.25)**, the common OMR convention. Reported separately as `multi`. |
| C10 | **Standard deviation**: sample or population? A shift with SD 0? | **Population SD** (the shift is the population). A shift with SD 0 gets the overall mean. Rounding is half away from zero. All of this is stored in each normalisation version. |
| C11 | **Ties after the brief's tie-breaks** (same marks, wrong count and DOB). | A final tie-break on roll number makes the order total and deterministic, which the rebuild-from-history check needs. |
| C12 | **Selection**: how candidates map to posts. | Each candidate applies to one department. Each department fills its vacancies with the best-ranked candidates who applied to it. |
| C13 | **WhatsApp opt-in vs "every candidate reached"**. | Transactional result notifications may go to WhatsApp as a fallback for candidates who did not opt in. This is assumed to be covered by consent at application time. |
| C14 | **Attendance order**. | Last-writer-wins by the **centre device's own timestamp and sequence number**, not arrival time. A later "absent" withdraws an already-released sheet. |
| C15 | **QR "anyone can check"** vs **"no one sees another's details"**. | The QR token is a random UUID with no personal data. The check shows a masked roll number, centre, shift and validity: no name, photo or date of birth. Result lookup needs roll number and DOB, and gives the same answer for "no such roll" and "wrong DOB". |

Assumptions: roll numbers are 8 digits (`26` + sequence), sheet serials are printed on the sheet (`SH<roll>`), and the scanning agency authenticates as one staff account. The demo runs at about 1/600 of the real scale, with the ratios preserved.

---

## 4. Architecture

```mermaid
flowchart LR
  subgraph Clients
    C[Candidates / staff<br/>React app]; H[District hubs<br/>simulator]; D[40 departments<br/>simulator]; GW[Payment gateway<br/>SMS · WhatsApp sims]
  end
  C & H --> G[API gateway<br/>routing · rate limit · trace id]
  G --> REG[registration] & PAY[payment] & ALC[allocation] & ACS[admitcard] & EXM[exam] & EVA[evaluation] & RES[result] & NTF[notification] & Q[query<br/>read side] & AUD[audit / ops]
  subgraph Broker[RabbitMQ]
    EV((events<br/>topic)); JB((jobs<br/>topic))
  end
  REG & PAY & ALC & ACS & EXM & EVA & RES & NTF -- outbox relay --> EV
  ALC & ACS & EXM & EVA & NTF -- outbox relay --> JB
  JB --> AW[allocation-worker] & CW[admitcard-worker ×N] & IW[ingest-worker ×N] & SW[scoring-worker ×N] & NW[notification-worker ×N]
  RES --> DW[department-worker ×N] --> D
  EV --> Q & AUD
  Q --- R[(Redis<br/>read models)]
  REG & PAY & ALC & ACS & EXM & EVA & RES & NTF & AUD --- PG[(PostgreSQL<br/>one DB per service)]
  ACS & EXM & REG --- S3[(MinIO / S3<br/>photos · sheets · PDFs)]
  PAY <--> GW; NW <--> GW
```

**One candidate, from application to published result**, through the events and queues:

1. `POST /api/auth/register`: registration writes the candidate and two outbox rows (`candidate.registered` v2 and v1).
2. payment and allocation consume them. The fee is paid, and `payment.fee_settled` is emitted from the payment outbox.
3. A controller runs allocation. A job on `allocation.run` reaches the allocation worker, which writes seats in one transaction and emits `allocation.seat_assigned` per changed candidate.
4. admitcard, exam, registration and query consume the seat. On release, the `admitcard.generate` jobs reach the workers, which emit `admitcard.generated`. query updates status and the QR record, and notification sends "admit card ready".
5. Exam day: the hub uploads a batch. Each sheet becomes a `scan.ingest` job. The ingest worker reads the OMR; once attendance says present, it emits `scan.sheet_ready` and evaluation stores the sheet.
6. Keys are finalised and shifts closed. A final scoring run puts chunks on `evaluation.scoring`, and the scoring workers score them. The last chunk triggers `evaluation.finalise`, which normalises and emits `evaluation.scores_batch` and `evaluation.run_completed`.
7. result builds the merit list as a draft revision and stages it in query via `result.revision_staged/entries`. The board schedules it (`result.revision_scheduled`).
8. At the minute, query starts answering lookups. result emits `result.revision_published` and `result.candidates_affected`; notification fans these out to `notify.whatsapp` / `notify.sms`, and department deliveries are signed and sent.

The trace view (Ops → Trace) shows every event and job a request caused.

### Service boundaries, with reasons

| Service | Owns | Why it is separate |
|---|---|---|
| registration | accounts, applications, photos | identity and personal data in one place; issues JWTs |
| payment | payments, signals, refunds, objection charges | money has the strictest invariants and its own failure modes (gateway); finance audits it alone |
| allocation | centres, shifts, applicant prefs, seats | the capacity invariant lives entirely inside one database, enforced by trigger |
| admitcard | card versions, its own copies of candidate and seat data | bursty bulk workload (9 lakh PDFs) that must not slow anything else |
| exam | expected sheets, batches, sheets, attendance, review queue | the noisy, failure-prone ingest edge (poor networks, corrupt images) is isolated from scoring |
| evaluation | keys, objections, runs, scores, normalisation | marks and their lineage; the re-scoring process is coordinated here |
| result | revisions, merit lists, department deliveries | publication and corrections are a separate concern from computing marks |
| notification | contacts, notifications, alerts | vendor rate limits and fallbacks; dedupe per channel |
| query | Redis read models only | the result-day hot path has no database and no dependency on the services behind it |
| audit/ops | append-only copy of every event and job | history for rebuilds, trace lookup, ops console |

**Workers** are separate processes from their service's API (same code base and DB), so each kind scales on its own (`--scale scoring-worker=8`) and can be killed without taking the API down. Each worker type pulls from its own queue, with a prefetch limit for back-pressure.

---

## 5. Key decisions (short records)

**ADR-1 RabbitMQ as the broker.** We need per-message acknowledgement and redelivery when a worker dies, dead-letter queues, delayed retries, and **priority queues** (a reissued admit card must jump the bulk run, scenario 5). RabbitMQ has all of these natively. Kafka would make priority, per-message retry and DLQs application code, and its replay strength is already covered by our audit event store. Redis Streams/BullMQ lack cross-language routing and are weaker on durability semantics. *Trade-off:* no built-in long-term log, which the audit service provides.

**ADR-2 Transactional outbox in every service.** State and the outgoing message are written in one DB transaction, and a relay publishes with publisher confirms. A crash between commit and publish just delays the message. *Trade-off:* at-least-once delivery, so every consumer is idempotent (ADR-3).

**ADR-3 Idempotent consumers (inbox table).** `(consumer, message_id)` is inserted in the same transaction as the handler's effects, and duplicates are skipped. Events also carry versions (seat version, photo version) so late or out-of-order events cannot overwrite newer state.

**ADR-4 Invariants enforced by the database, not only by code.** Seats: a trigger plus `UNIQUE(centre_shift, seat_no)` plus `PK(candidate)`. Fees: partial unique indexes allow one success and one in-flight attempt per purpose. Refunds: `UNIQUE(refund_key)`. Scores: `PK(run_id, serial)`. Notifications: `UNIQUE(candidate, key, channel)`. Code bugs then become errors, never broken invariants.

**ADR-5 Pure, deterministic allocator.** Allocation is a pure function (in-memory, 9 lakh applicants in ~2.5 s) written to the DB in one transaction. That makes it testable at full scale and property-testable, and gives determinism by construction (stable sort by application time and candidate ID, tie-breaks on IDs).

**ADR-6 Scoring runs as chunked jobs.** A run snapshots key versions and the sheet set, then splits into chunks of 250. Each chunk is scored, its task marked done and the run counter incremented in **one transaction**, so a killed worker commits nothing. The worker finishing the last chunk enqueues finalise. A revised key always starts a run over **all shifts**, which prevents last year's "applied to two shifts but not the third".

**ADR-7 CQRS read side for result day.** query holds results, admit-card status and QR checks in Redis, pre-staged before publication and rebuilt from the audit log on demand. Lookups touch one Redis HGET plus an in-process schedule cache.

**ADR-8 Platform clock.** `clock.now()` = wall clock + an offset in Redis. Publication, DLR timeouts and retry schedules all use it, so scenarios like "one hour late" or "down for a day" run in seconds.

**ADR-9 Event versioning: version in the routing key, dual publishing, upcasters.** `candidate.registered.v1` and `.v2` are separate routing keys. During migration the producer publishes both. allocation stays a v1 consumer; v2 consumers also accept v1 through an upcaster, which covers old producers and history replay. A consumer only binds to versions it understands, so a future v3 cannot break it.

**ADR-10 One code base, many deployables.** All services share a package and one image; each container runs a different entry file. This keeps the shared platform library (outbox, inbox, broker, tracing) consistent. Service boundaries are enforced by separate databases and by not importing each other's modules.

**ADR-11 Real OMR, small format.** Sheets are generated PNG bubble grids, and the ingest worker reads pixel darkness inside every bubble. Faint marks give "ambiguous" (human review), and a truncated or damaged file is corrupt. This exercises the real failure paths without a vision model.

---

## 6. Scenario coverage

Every scenario has an automated check in `src/runner/scenarios.ts`, run by `npm run scenario -- <n>` and by `tests/scenarios/scenarios.test.ts`. After each scenario, **every invariant** is checked (`src/runner/invariants.ts`), including against the simulators' independent records (gateway ledger, vendor logs, department receipts).

| # | Scenario | Status | Evidence (seed 42, scale 1, measured) |
|---|---|---|---|
| 1 | Payment timeout, duplicate and late callbacks | **Pass** | 20 applicants × 3 callbacks each, 1 charge each on the gateway ledger, no second order |
| 2 | Allocation at scale, re-run identical | **Pass** | 2,000 live (513 ms); 9 lakh in the unit test (~2.5 s); identical hash, 0 seats changed on re-run |
| 3 | Centre cancelled, only its candidates move | **Pass** | 27 moved, 0 others disturbed, all reissued, old QR invalid, 1 notification each |
| 4 | Worker killed mid bulk generation | **Pass** | 1,500 cards, one worker then all workers SIGKILLed, ~20 jobs redelivered, 0 gaps, 0 duplicates |
| 5 | Photo update jumps the bulk queue | **Pass** | reissue done while 412 bulk cards were still pending; only 1 card regenerated |
| 6 | Status checks during generation | **Pass** | 3,000 requests at 100 concurrency, 0 errors, queue positions shown (p95 ~0.5 s while generating on 2 shared vCPUs) |
| 7 | Broken upload resumes; batch uploaded twice | **Pass** | exact missing list reported, early complete refused, resume sent only the missing sheets, 1 copy per serial, scored once |
| 8 | Unreadable sheets → review queue | **Pass** | 15 to review; 985 scored provisionally at once; closure refused until reviewed; final run has all 1,000 |
| 9 | 12,000 objections, exactly-once refunds | **Pass** (scaled) | 960 objections / 1,831 questions; 474 upheld, 474 refunds, each paid once despite a 30% failing refund API and duplicate callbacks |
| 10 | Revised key: 3 changed, 1 dropped | **Pass** | every shift-1 sheet on key v2; for every candidate, Δraw = Σ explained per-question deltas; new normalisation version |
| 11 | Scoring worker crash mid re-score | **Pass** | 3,000 sheets / 12 chunks, workers killed twice, every sheet scored exactly once, full lineage |
| 12 | Live at the minute; lookups with scoring stopped | **Pass** | 425 at minute −1 s, 200 at +0.5 s; 3,000 lookups with evaluation/result/exam/admitcard stopped: 0 errors (p99 82 ms) |
| 13 | SMS 100/s with silent 2% drops | **Pass** | 34 of 1,500 dropped → exactly 34 WhatsApp fallbacks; max 100 SMS in any second; no duplicates per channel |
| 14 | Correction after publication; department down a day | **Pass** | ranks changed (899); all 40 affected departments notified; the down one retried and acknowledged after the clock moved +1 day |
| 15 | Offline attendance, late and out of order | **Pass** | held until attendance arrived; out-of-order records resolved by device time; late absence withdrew a released sheet |
| 16 | Corrupt image isolated, someone told | **Pass** | 3 corrupt isolated, 597 processed, alert to scanning agency/ops, empty DLQ, closure blocked until rescan |
| 17 | Event shape change, versions side by side | **Pass** | v1 + v2 dual published; v1-only consumer complete; a legacy v1-only producer read by v2 consumers via upcaster; no DLQ |
| 18 | Merit list deleted and rebuilt from history | **Pass** | rebuilt from audit events: checksum equal, identical row by row; read model rebuilt and serving |

**Property tests** (random action sequences, not hand-picked):
- `tests/property/allocation.pure.test.ts`: invariants 2 and 3 over 400 random sequences of {full run, late applicants, centre cancellation, re-run}.
- `tests/property/sheets.live.test.ts`: invariant 4 against the running platform, over random partial uploads, early completes, resumes and duplicate batches.
- `tests/property/payments.live.test.ts`: invariant 1 against the running platform, over random clicks, timeouts, replays and fail-then-succeed.
- `tests/property/scoring.pure.test.ts`: scoring identities, and that explanations always add up.

---

## 7. Known bugs and limitations

- **Scale tested**: the live scenarios run at roughly 1/300 to 1/1,000 of production volume on one 2-vCPU host. The allocator is tested at the full 9 lakh, and the rest is extrapolated in operations.md, not measured at full scale.
- **Single broker and DB instance** in the compose setup: no RabbitMQ quorum queues or Postgres replica. Production needs both (see operations.md).
- **OMR is simplified**: fixed layout, no skew or rotation correction, and the roll number comes from bubbles rather than a barcode.
- **Shared object store buckets**: admitcard reads the photo object written by registration, by key, from an event. Objects are immutable per version, but it is a shared resource.
- **Gateway trusts its own JWTs**, and services verify the same HS256 secret. Production would use asymmetric keys and mTLS between services.
- **Department secrets** are derived from one master secret for the demo; production would issue and rotate one per department.
- **Notification fan-out** inserts one row per candidate per message: fine at this scale, but 9 lakh rows per publication would want batched `COPY`.
- **Admit-card queue position** is exact, but the time estimate uses the last minute's throughput.
- **Demo-only internal endpoints** (`/internal/*`, guarded by a shared token) exist for reset, seeding and the runner. `ALLOW_RESET=false` disables reset on a public deployment.
- **The UI** covers the main operations of every role. Bulk operations (seeding, hub runs) are done by the simulators and runner, not the UI.

---

## 8. AI usage and how it was checked

AI (Claude) was used throughout: deriving requirements from the brief, drafting the architecture, writing most of the code, tests and docs, and debugging. It was checked like this:

- **Nothing is claimed without a test.** Every scenario row above comes from the scenario runner's report (`reports/scenarios-*.json`), which checks the platform's own records and the simulators' independent ledgers.
- **The tests found real bugs during development:**
  - Scoring runs started before every sheet event had arrived, so only part of the cohort was scored. The fix: a final run requires closure counts to match.
  - Corrupt sheets did not block shift closure, which would have silently dropped those candidates. They now block until rescanned or rejected.
  - A SQL parameter was typed both as a UUID and as text, which broke re-normalisation.
  - The hub simulator read expected sheets before allocation events had propagated, so it uploaded only part of the cohort. The fix: wait on downstream counts, not queue depth.
  - Faults injected before a reset were cleared by the reset.
- **Invariants are enforced by the database** (ADR-4), so a mistake in generated code shows up as an error, not as a quietly broken invariant.
- **Pure logic** (allocation, scoring, normalisation, merit) is unit- and property-tested independently of the services.
- **Throughput and latency figures** in operations.md come from runs on this setup, never from estimates.
