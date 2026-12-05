# Operations

## 1. Deployed setup

**Demo / review deployment: one VM running the same `docker compose` file.** Recommended: a 4 vCPU / 8 GB VM (e.g. Hetzner CPX31, DigitalOcean 8 GB, or AWS t3.large) with Docker. To deploy:

```bash
git clone <repo> && cd ParikshaHub
cp .env.example .env        # set real secrets; PUBLIC_BASE_URL=https://<your-domain>
docker compose up -d --build
# put Caddy / nginx (or a Cloudflare tunnel) in front of :8080 for HTTPS
```

After the demo data has loaded (the `seeder` container exits), set `ALLOW_RESET=false` and run `docker compose up -d` again, so the public site cannot be reset.

**Production shape** (what the compose services map to):

| Compose service | Production |
|---|---|
| gateway | 3+ replicas behind a load balancer / CDN |
| query | 6–10 replicas (stateless; Redis-backed) |
| other services | 2 replicas each |
| workers | autoscaled on queue depth (KEDA on RabbitMQ queue length) |
| PostgreSQL | managed, one logical DB per service (separate instances for payment and evaluation), with a standby replica and PITR |
| RabbitMQ | 3-node cluster with **quorum queues** |
| Redis | primary + replica with AOF, used for read models; a separate small instance for rate limits and the clock |
| MinIO | S3 (or MinIO in erasure-coded mode) |

## 2. Measured numbers (this repository, one 2-vCPU host running *everything*)

All numbers below were measured on the development host: 2 vCPU, 7 GB RAM, every service, worker, broker, database and simulator on the same machine. Reports are in `reports/`.

| Workload | Measured | Notes |
|---|---|---|
| Allocation (pure algorithm) | **900,000 applicants in ~2.4 s**; re-run identical | `tests/unit/allocation.test.ts` |
| Allocation run incl. DB write | 2,000 applicants in 0.5 s | scenario 2 |
| Admit-card PDFs | **1,500 cards in 34 s with 2 workers ≈ 44 cards/s** (~22/s per worker, CPU-bound PDF + QR) | demo run |
| Sheet ingestion (OMR read) | ~12 ms CPU per sheet ≈ 80 sheets/s per worker; 1,480 sheets uploaded + read in 35 s | demo run |
| Scoring + normalisation | 1,480 sheets per run in 0.5–1.0 s; 3,000 sheets / 12 chunks with 2 workers killed mid-run: completed, 0 duplicates | scenarios 10, 11 |
| SMS sending | 95/s sustained (shared token bucket), never > 100 in any second at the vendor | scenario 13 |
| **Result lookups** | **peak ≈ 2,600 req/s, p99 40 ms at 50 connections, 118 ms at 100, 394 ms at 200; 0 errors up to 400 connections; struggles at 400 (p99 581 ms)** | `npm run loadtest`; gateway → query → Redis |
| Lookups with scoring/result services stopped | 3,000 lookups, 0 errors, p99 82 ms | scenario 12 |

**What breaks first in the lookup path:** the single gateway process and the single query process (Node is single-threaded), at roughly 2,500 req/s each on this host. Redis is far from its limit (one `HGET` per lookup). Throughput scales linearly with gateway + query replicas.

## 3. Admit-card release (9 lakh cards, ~9 lakh downloads in 48 h)

- **Work:** 9 lakh PDFs at ~22 cards/s per worker core.
  - 20 workers → 440/s → **~35 minutes**.
  - 40 workers → ~17 minutes.
- **What scales:** `admitcard-worker` replicas. Each needs ~1 vCPU, and they share nothing except the queue.
- **Queue draining:** release inserts 9 lakh rows and 9 lakh outbox rows in one set-based statement (seconds). The relay publishes ~5–10k msgs/s, and workers drain at N × 22/s. Candidates see their **position** (Redis sorted set) and an estimate from the last minute's throughput.
- **Reissues** (photo changes, cancelled centres) are queued at priority 9 and served before any bulk job.
- **Downloads:** 9 lakh in 48 h averages ~5/s, with peaks perhaps 200/s. Each is a Redis lookup plus streaming a ~8 KB PDF from S3 through the query service. For real scale, put the PDFs behind a CDN with short-lived signed URLs.
- **What breaks first:** CPU on the workers (PDF rendering), then S3 PUT rate (fine for S3; for MinIO, use erasure-coded mode on several disks).
- **Correctness:** at most one live card per candidate (partial unique index). Jobs are idempotent and object keys deterministic. `GET /internal/invariants` on admitcard reports seated candidates without a card, stale cards (old photo or old seat) and multiple live cards. All three are alerted on.

## 4. Result day (20 lakh lookups in the first hour, 9 lakh notifications)

**Before the minute**
1. The final run completes and result creates the draft revision. The draft is staged into Redis (9 lakh entries ≈ 600 MB in a Redis hash; size Redis accordingly).
2. The board schedules the minute. query replicas warm up.
3. The visibility gate is `clock ≥ publishAt` evaluated by every replica, so no job has to flip anything at the minute.

**Lookups:** 20 lakh in an hour averages 556/s; the first minutes may reach 5–10× that, around 5,000 req/s. From the measurement above, ~2,500 req/s per gateway + query pair.
- Plan for **4 gateway + 6 query replicas** (≈ 10–15k req/s headroom), plus a CDN in front of the static app.
- The per-IP rate limit on `/api/public` (gateway) stops scrapers.
- Lookups never touch PostgreSQL or the scoring or result services, so a failure behind the read model does not take the site down (scenario 12).

**Notifications:** see the channel decision in solution.md C1.
- SMS at 100/s caps at 3.6 lakh/hour. WhatsApp at ~900/s handles the opted-in majority in ~10 minutes.
- Unconfirmed SMS (no delivery receipt within `SMS_DLR_TIMEOUT_MS`) fall back to WhatsApp, and vice versa. The `UNIQUE(candidate, key, channel)` row makes a duplicate on a channel impossible.
- **To meet 30 minutes for everyone**, the board must buy either a second SMS route (≥ 200/s combined) or broader WhatsApp opt-in. The platform supports both by configuration.

**Departments:** 40 signed POSTs per revision; retries continue until acknowledged.

**What breaks first:**
1. The SMS vendor rate (by design: workers wait, queues hold the backlog).
2. Lookup capacity, if under-replicated.
3. RabbitMQ disk, if 9 lakh notification jobs pile up. That is ~500 MB; give quorum queues enough disk.

## 5. How marks and money stay correct

- **Money:**
  - Partial unique indexes allow one successful fee and one in-flight attempt per candidate.
  - No new order is created while an outcome is unknown; the reconciler asks the gateway.
  - Duplicate charges are auto-refunded, and refunds are keyed `UNIQUE(refund_key)`.
  - Every gateway signal is stored (`payment_signals`) for the finance audit trail. The Finance screen shows conflicts that need review.
- **Marks:**
  - `PK(run_id, serial)` means no sheet is scored twice per run.
  - A run covers all shifts with explicit key versions, and only a final run (all shifts closed, all released sheets present, keys final) can be published.
  - Every mark row joins to its sheet image hash, key version and normalisation version (checked by `/internal/invariants`).
  - Corrections are new revisions, and merit lists can be rebuilt from the audit log and compared by checksum.

## 6. Monitoring and alerts

| Signal | Source | Alert when |
|---|---|---|
| Queue depth / consumers per queue | RabbitMQ management API (Ops → Queues) | a work queue has 0 consumers; depth growing for 10 min |
| DLQ depth | same | any `*.dlq` > 0 |
| Retry-tier depth | same | sustained > 1% of throughput |
| Service health | `/health` on every service (Ops → Health) | any `down` for 1 min |
| Payment conflicts | `payments.needs_review` | > 0 |
| Pending refunds older than 1 h | `refunds` | > 0 |
| Admit-card invariants | `admitcard /internal/invariants` | stale or multiple live cards > 0 |
| Corrupt sheets | `alerts` table, `scan.sheet_corrupt` events | any (scanning agency is notified automatically) |
| Department deliveries failing | `department_deliveries.attempts > 5` | per department |
| Notification not confirmed | notification `/admin/stats` | unconfirmed > 2% after 30 min |
| Lookup latency | gateway / query p99 | > 300 ms |

Logs are structured JSON with `traceId` on every line, and every event and job is in the audit store. Ops → Trace shows everything one request caused.

## 7. Rough monthly cost

| Item | Demo (single VM) | Production (exam season, approximate list prices) |
|---|---|---|
| Compute | 1 × 4 vCPU / 8 GB VM: ~₹2,500–4,000 | ~16 vCPU baseline for services + autoscaled workers (bursting to ~60 vCPU for release and result day): ~₹60,000–90,000 |
| PostgreSQL | in compose | managed, 2 vCPU HA + 200 GB: ~₹25,000 |
| RabbitMQ | in compose | 3 small nodes: ~₹15,000 |
| Redis | in compose | 8 GB HA: ~₹12,000 |
| Object storage + CDN | in compose | 2 lakh sheet images/night × ~40 KB ≈ 8 GB/night, ~250 GB/season, plus 9 lakh PDFs: ~₹3,000 storage + CDN egress ~₹8,000 |
| SMS | n/a | ~₹0.15–0.25/SMS: 9 lakh × 3 messages ≈ ₹4–7 lakh per cycle (the dominant cost) |
| WhatsApp | n/a | ~₹0.35–0.80/conversation (utility): ≈ ₹3–7 lakh per cycle |
| **Total** | **~₹3,000–4,000** | **~₹1.5–2 lakh/month infrastructure + messaging per cycle** |

Messaging dominates, which is why channel policy (C1) is a board-level cost decision.

## 8. Runbook snippets

```bash
docker compose ps                                   # what is running
docker compose up -d --scale admitcard-worker=8     # scale a worker
docker compose kill scoring-worker                  # crash a component (restart policy brings it back)
docker compose logs -f evaluation | grep <traceId>  # follow one trace
docker compose run --rm runner invariants           # check every invariant now
docker compose run --rm runner 4                    # scenario 4 with a worker killed
```

Replaying a DLQ after fixing the cause: Ops → Queues → **Replay**, or `POST /api/ops/dlq/<queue>/replay` (ops role).
