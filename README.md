# ParikshaHub

An event-driven platform that runs a state recruitment exam from application to final selection: fees, centre allocation, admit cards, answer-sheet scanning, scoring, answer-key objections, result publication and notifications. It is built so that none of last year's failures can happen again. Built for the Algohire Technologies Software Engineer (Full Stack) take-home.

- **Live URL:** `<add after deploying, see docs/operations.md §1>`
- **Walkthrough video (≤ 3 min):** `<add Loom / Google Drive link>`

| Document | What's in it |
|---|---|
| [docs/solution.md](docs/solution.md) | derived requirements, conflicts and decisions, architecture diagram, service boundaries, decision records, **scenario table**, limitations, AI usage |
| [docs/events.md](docs/events.md) | every event and queue: shapes, versions, producers, consumers, retry rules, how a department verifies a notification |
| [docs/openapi.yaml](docs/openapi.yaml) | OpenAPI 3 spec for every public and department endpoint |
| [docs/operations.md](docs/operations.md) | deployment, measured numbers, admit-card release, result day, monitoring, cost |

## Quick start (fresh clone, only Docker needed)

```bash
git clone <this repo> ParikshaHub && cd ParikshaHub
docker compose up -d --build
```

That one command starts everything:

- PostgreSQL, RabbitMQ, Redis and MinIO;
- 10 services and the gateway;
- 6 kinds of worker (several replicas each);
- the simulators;
- a one-off **seeder** that loads demo data: 1,500 candidates going through allocation, admit cards, scanning, scoring and published results.

The first build takes a few minutes. Watch the seeder with `docker compose logs -f seeder`. When it prints "Demo ready", open **http://localhost:8080**.

Other UIs: RabbitMQ management at http://localhost:15672 (parikshahub / parikshahub) and the MinIO console at http://localhost:9001.

Migrations: every service applies its own Drizzle SQL migrations (`drizzle/<service>/`) on start-up, under an advisory lock so replicas don't race. To regenerate after a schema change: `npm run db:generate -- <service>`.

## Demo logins

| Role | Email | Password |
|---|---|---|
| Candidate | candidate@parikshahub.demo | Candidate@123 |
| Board administrator | admin@parikshahub.demo | Admin@123 |
| Examination controller | controller@parikshahub.demo | Controller@123 |
| Finance | finance@parikshahub.demo | Finance@123 |
| Scanning agency | scanning@parikshahub.demo | Scanning@123 |
| Subject expert | expert@parikshahub.demo | Expert@123 |
| Recruiting department (DEP01) | dept01@parikshahub.demo | Department@123 |
| Operations / IT cell | ops@parikshahub.demo | Ops@123 |

The sign-in page also has one-click buttons for each role. All data is simulated, and the board is fictional.

## Tests, scenarios and load test (same way, through Docker)

```bash
docker compose run --rm tests                      # full suite: unit + property + all 18 scenarios (live)
docker compose run --rm tests tests/unit tests/property/allocation.pure.test.ts   # only the fast, pure tests

docker compose run --rm runner 4                   # one scenario (here: admit-card worker killed halfway)
docker compose run --rm runner 1,2,4,7,10          # several
docker compose run --rm runner all --seed 7 --scale 2
docker compose run --rm runner invariants          # check every invariant against the current state

docker compose run --rm loadtest                   # result-lookup load test (needs published results, e.g. demo data)
```

Each scenario:

1. resets the platform and builds its world from the seed;
2. injects its faults (gateway timeouts, killed workers, vendor drops, a department down for a day, corrupt images and so on);
3. checks its own assertions, then **every invariant**, against the services and against the simulators' independent ledgers.

Reports are written to `reports/`. The runner kills and restarts containers through the Docker socket, so the kills are real.

> Scenarios reset all data. Run `docker compose run --rm runner demo` afterwards to load the demo data again.

## Scale a worker, kill a component

```bash
docker compose up -d --scale admitcard-worker=6 --scale scoring-worker=4
docker compose kill scoring-worker        # crash it; watch Ops → Queues while it restarts
docker compose stop result evaluation     # results still served by the read model (scenario 12)
docker compose start result evaluation
```

The **Ops console** (log in as ops) shows service health, queue depth, consumers, retries and DLQs (with replay). It also has the platform clock (move time forward to test publication minutes and retries), fault switches for every simulator, and trace lookup by `x-trace-id`.

## Running without Docker (development)

You need Node 22, PostgreSQL 16, RabbitMQ 3.12+ (with the management plugin), Redis 7 and any S3-compatible store on :9000.

```bash
npm ci && (cd web && npm ci && npm run build)
source scripts/dev-env.sh
npm run dev          # local supervisor: starts all services and workers, restarts crashed ones, control API on :4999
npm run seed:demo    # demo data
npm run scenario -- 4
npm test
npm run loadtest
```

## What's where

```
src/common/        platform library: outbox, inbox, RabbitMQ topology/retries/DLQ, clock, tracing, auth, S3, OMR format, event versions
src/services/      registration · payment · allocation · admitcard · exam · evaluation · result · notification · query · audit
                   (each: schema.ts, main.ts = API + consumers, worker.ts where it has a worker pool)
src/gateway/       API gateway (routing, rate limits, trace ids, serves the web app)
src/simulators/    payment gateway, SMS, WhatsApp, department endpoints, scanning hub (all with fault switches)
src/runner/        scenario runner: 18 scenarios + invariant checker
src/loadtest/      result lookup load test
tests/             unit, property (pure + live), scenarios
drizzle/           SQL migrations per service
web/               React + Vite app
docs/              solution, events, openapi, operations
```

## Deployment

See [docs/operations.md §1](docs/operations.md#1-deployed-setup). In short: a 4 vCPU / 8 GB VM with Docker, `docker compose up -d --build`, a TLS proxy in front of port 8080, and `ALLOW_RESET=false` once the demo data has loaded.
