# Contest Document Verifier

A self-hosted pipeline that turns client PDFs (invoices, leases, market reports) into **reviewed** structured data.

Upload a PDF → the text is parsed → a local LLM (`gemma3:4b` via Ollama) extracts the document type's expected fields → a human approves or corrects every value **beside the exact passage it came from** → when a revised version of the document arrives, the reviews that still apply are carried over automatically and only the genuinely changed fields come back for re-review.

Built as a **Turborepo** TypeScript monorepo: PostgreSQL is the durable system of record, Redis/BullMQ coordinates work, MinIO stores the raw PDFs, and a React review workstation is the human interface. No cloud API keys or paid LLM providers are required — everything runs locally.

---

## Contents

- [What it does](#what-it-does)
- [Requirement → implementation map](#requirement--implementation-map)
- [Tech stack](#tech-stack)
- [Architecture](#architecture)
- [Quick start](#quick-start)
- [Guided tour — what to click first](#guided-tour--what-to-click-first)
- [HTTP API](#http-api)
- [Data model](#data-model)
- [Coordination and failure recovery](#coordination-and-failure-recovery)
- [Key design decisions](#key-design-decisions)
- [Tests and verification](#tests-and-verification)
- [Configuration](#configuration)
- [Troubleshooting](#troubleshooting)
- [Scoped out and next steps](#scoped-out-and-next-steps)
- [Scaling to 10,000+ documents](#scaling-to-10000-documents)
- [Repository docs](#repository-docs)

---

## What it does

- **Ingests PDFs instantly.** `POST /documents` writes the file to object storage plus a `queued` row in Postgres and returns `201`. Parsing and LLM extraction happen behind a queue — an upload never waits on the model.
- **Extracts with a local LLM** using structured output (JSON Schema → Ollama `format`, `temperature: 0`) for the fields declared in [`expected-fields.json`](./expected-fields.json).
- **Defends against hallucination.** Every extracted value carries the verbatim quote it came from; the quote is validated against the parsed text of *the version being extracted* before the value is stored. A fabricated quote becomes a **gap** (`value: null` + reason), never a value.
- **Never guesses.** A field the model cannot find is a gap with an explicit reason, visible in the UI.
- **Human-in-the-loop review.** Each value is shown next to its source quote; the reviewer approves it or corrects it (with an optional note). Clicking a quote highlights and scrolls to `[evidenceStart, evidenceEnd]` in the version's parsed text.
- **Survives restarts and a Redis `FLUSHALL`.** Durable state is in Postgres; Redis only dispatches work. A reconciler re-enqueues any queued job missing from Redis and recovers expired worker leases, so nothing is ever stuck.
- **Is idempotent.** Extracting the same version twice (retry, crash recovery, impatient user) cannot duplicate values — enforced by `@@unique([versionId, fieldName])` plus upserts inside a fencing-lease transaction.
- **Carries reviews across versions.** A field whose evidence is unchanged keeps its approval/correction and is marked `carried_over`; a field whose evidence changed returns to `pending` with the previous version's value and review shown side by side.
- **Keeps history immutable.** Earlier versions, their parsed text, their values, and their reviews all remain queryable — `v1` is never overwritten when `v2` arrives.
- **Shows failures as a state**, not a stack trace: a version that fails parsing or extraction ends up visibly `failed` with `lastError`, and is retryable from the API or the UI.

---

## Requirement → implementation map

| Requirement | Where it lives |
|---|---|
| Upload feels instant, never waits for the LLM | [`apps/api/src/routes/documents.ts`](./apps/api/src/routes/documents.ts) — MinIO put + `queued` row, then `201` |
| Restart must not lose work | `extraction_jobs` outbox + `extraction_leases` in Postgres; [`apps/worker-supervisor/src/reconciler.ts`](./apps/worker-supervisor/src/reconciler.ts) |
| Extracting a version twice must not duplicate values | `@@unique([versionId, fieldName])` in [`packages/db/prisma/schema.prisma`](./packages/db/prisma/schema.prisma) + `upsert` under a fencing lease in [`apps/worker-supervisor/src/processor.ts`](./apps/worker-supervisor/src/processor.ts) |
| A failure is a state, not an exception | `document_versions.status = 'failed'` + `lastError`; `POST /documents/:id/versions/:version/retry` |
| Redis `FLUSHALL` is not a disaster | Reconciler re-enqueues `queued` jobs missing from BullMQ and expires stale leases every 5s |
| Evidence must appear verbatim in the version's text | [`packages/shared/src/verbatim.ts`](./packages/shared/src/verbatim.ts) — exact match, then whitespace-collapsed shadow match with raw-offset mapping |
| Unfound field = gap with a reason | `is_gap` / `gap_reason` on `extracted_values`, surfaced by the UI |
| Prompt and raw LLM response kept for debugging | `extraction_jobs.prompt_text` / `raw_llm_response` |
| Evidence validation works per version, even after `v2` exists | `document_versions.parsed_text` is stored per version; offsets are relative to that version |
| Unchanged evidence keeps its review | `evaluateCarryOver` tier 1: SHA-256 of normalized evidence + normalized value match |
| Evidence shifted around (added paragraphs, reflow) is not a false change | `evaluateCarryOver` tier 2: identical normalized surrounding source line in both versions |
| Changed evidence → `pending` with the previous value/review shown | `is_changed_from_prev` + `carry_over_source_value_id`, rendered as a diff card |
| New version while the previous one is still extracting | `v2` extraction is delayed with `moveToDelayed(2000)` until earlier versions leave `queued`/`extracting` |
| Old versions stay queryable | Immutable `document_versions` rows + version selector (`?version=N`) |

---

## Tech stack

| Layer | Choice |
|---|---|
| Monorepo | npm workspaces + **Turborepo** |
| Language / runtime | TypeScript (strict, ESM) on Node.js ≥ 22 |
| API | Express 5 + Multer + Zod |
| Queue | BullMQ on Redis 7 |
| Database | PostgreSQL 16 via Prisma v7 (`@prisma/adapter-pg`) |
| Object storage | MinIO (S3 API, AWS SDK v3) |
| PDF parsing | `mupdf` WASM (`toStructuredText("preserve-whitespace")`) |
| LLM | Ollama `gemma3:4b`, JSON-Schema-constrained output |
| Web UI | React 19 + Vite 6 + Tailwind v4 + TanStack Query + Motion + GSAP + Lenis |
| Tests | Vitest |
| Infra | Docker Compose |

---

## Architecture

```mermaid
flowchart LR
    subgraph Browser
        Web["React workstation<br/>(Vite :5173)"]
    end

    subgraph API
        Express["Express 5 REST :3001<br/>/health · /admin/queues"]
    end

    Redis[("Redis 7<br/>BullMQ 'extraction' queue")]
    PG[("PostgreSQL 16<br/>system of record")]
    MinIO[("MinIO<br/>raw PDFs")]
    Ollama["Ollama<br/>gemma3:4b"]

    Web -->|"REST + 1500ms polling"| Express
    Express -->|"MinIO put · queued row · 201"| MinIO
    Express --> PG
    Express -->|"best-effort enqueue"| Redis

    Parser["parser-worker<br/>FOR UPDATE SKIP LOCKED"] -->|"claim pending parse"| PG
    Parser -->|"download PDF"| MinIO
    Parser -->|"parsed_text + extraction_job"| PG
    Parser -->|"enqueue"| Redis

    Supervisor["worker-supervisor<br/>reconciler + ephemeral children"] -->|"outbox + lease recovery"| PG
    Supervisor -->|"consume jobs"| Redis
    Redis --> Child["ephemeral LLM child"]
    Child --> Ollama
    Child -->|"fenced commit: values + reviews"| PG
```

### Workspaces

```text
apps/
├── api/                 # Express 5 REST API + Multer uploads + Zod validation + Bull Board
├── parser-worker/       # Postgres FOR UPDATE SKIP LOCKED poller + MuPDF WASM text extraction
├── worker-supervisor/   # Outbox/lease reconciler + ephemeral child LLM workers (Ollama)
└── web/                 # React + Vite + Tailwind v4 + TanStack Query review workstation
packages/
├── shared/              # expected-fields loader, Zod/JSON schemas + prompt builder, verbatim gate, carry-over matcher
└── db/                  # Prisma v7 schema/migrations, MinIO storage, BullMQ factory, v1 seed
```

Turborepo wires the tasks together: `db:generate` runs first, packages build before apps, and `dev` is a persistent task that starts all four services together. See [`turbo.json`](./turbo.json).

---

## Quick start

### Prerequisites

- **Node.js** `>= 22` and **npm** `>= 10`
- **Docker** (runs PostgreSQL 16, Redis 7, MinIO)
- **Ollama** running on `http://localhost:11434` with the model pulled:
  ```bash
  ollama pull gemma3:4b
  ```

### Setup and run

```bash
# 1. Install all workspace dependencies
npm install

# 2. Configure environment (defaults match docker-compose.yml, so no edits needed)
cp .env.example .env

# 3. Start PostgreSQL 16 (port 5433), Redis 7 (6379), MinIO (9000/9001)
docker compose up -d

# 4. Generate the Prisma client, apply migrations, seed v1 of the three sample documents
npm run db:generate
npm run db:migrate
npm run db:seed

# 5. Start API, parser worker, worker supervisor and web UI via Turborepo
npm run dev
```

| Service | URL |
|---|---|
| Review workstation | <http://localhost:5173> |
| API + health check | <http://localhost:3001/health> |
| Bull Board queue inspector | <http://localhost:3001/admin/queues> |
| MinIO console | <http://localhost:9001> (`verifier_minio` / `verifier_minio_secret`) |

The Docker Compose stack (Postgres, Redis, MinIO) is also wrapped as `npm run infra:up` / `npm run infra:down`.

---

## Guided tour — what to click first

1. Open <http://localhost:5173>. The three seeded v1 documents (`doc-invoice-001`, `doc-lease-001`, `doc-report-001`) move from `queued` → `extracting` → `extracted` on their own.
2. Open **Market report excerpt — Eastport Rental Market, Q3** (`doc-report-001`) and confirm `median_household_income` is surfaced as a **Gap** with an explicit reason — never guessed.
3. Open **Invoice — Meridian Office Supplies** (`doc-invoice-001`). Click a verbatim quote on the left to highlight and scroll to that exact passage on the right. **Approve** `invoice_number`, `issue_date`, `due_date`, `total_amount`, and **Correct** `vendor_name` (optionally with a note).
4. In the detail header, click **Upload v2** and select [`invoice-001.v2.pdf`](./invoice-001.v2.pdf) (filter pills — *All Fields*, *Needs Review*, *Changed*, *Carried Over*, *Gaps* — make the interesting rows easy to find).
5. Watch `v2` extract asynchronously: `invoice_number`, `issue_date`, and `vendor_name` automatically **carry over** their v1 reviews (including your correction and note), while `due_date` and `total_amount` return to **Pending** with a side-by-side **Previous Version (`v1`) diff** card. Switch between `v1` and `v2` in the version selector to confirm `v1` is untouched.

You can also drive the same flow by hand — see the curl examples below.

---

## HTTP API

Base URL: `http://localhost:3001`

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/health` | Postgres, Redis, MinIO and Ollama readiness (`ok`, `degraded_llm`, `unhealthy`) |
| `GET` | `/schema/fields` | Field definitions from `expected-fields.json` |
| `GET` | `/documents` | Document list with latest version status and review progress |
| `POST` | `/documents` | Upload a PDF (multipart: `file`, `type`, optional `id`, `title`) → `201` immediately |
| `POST` | `/documents/:id/versions` | Upload the next version (multipart: `file`) → `201` immediately |
| `GET` | `/documents/:id?version=N` | Metadata, all version summaries, active version's parsed text, values, reviews, previous-version diff |
| `GET` | `/documents/:id/progress?version=N` | Counts: `total`, `pending`, `approved`, `corrected`, `carriedOver`, `gaps` |
| `GET` | `/documents/:id/versions/:version/pdf` | Streams the raw PDF from MinIO for the side-by-side preview |
| `POST` | `/documents/:id/versions/:version/retry` | Retries a `failed` version (re-parses if parsing failed, otherwise re-queues extraction) |
| `POST` | `/values/:id/review` | `{ action: "approve" \| "correct", correctedValue?, note?, reviewerName? }` |
| `GET` | `/admin/queues` | Bull Board dashboard for the `extraction` queue |

### Examples

```bash
# Health (includes which of the four dependencies are reachable)
curl -s http://localhost:3001/health | jq

# Upload a brand-new document — returns 201 before any parsing happens
curl -s -F type=invoice -F file=@invoice-001.pdf \
  http://localhost:3001/documents | jq

# Upload a revised version of an existing document
curl -s -F file=@invoice-001.v2.pdf \
  http://localhost:3001/documents/doc-invoice-001/versions | jq

# Inspect a specific version: parsed text, values, evidence, reviews, diff
curl -s "http://localhost:3001/documents/doc-invoice-001?version=2" | jq '.activeVersion.values[]'

# Review progress for the current version
curl -s http://localhost:3001/documents/doc-invoice-001/progress | jq

# Approve a value, or correct it with a note
curl -s -X POST http://localhost:3001/values/<extractedValueId>/review \
  -H 'content-type: application/json' \
  -d '{"action":"correct","correctedValue":"Meridian Office Supply Co.","note":"Vendor renamed"}' | jq

# Retry a failed version
curl -s -X POST http://localhost:3001/documents/doc-invoice-001/versions/1/retry | jq
```

Uploads are validated (PDF magic bytes `%PDF-`, size limit) and rejected with `400`/`413` otherwise. All request/response shapes are defined by Zod schemas next to the route handlers.

---

## Data model

PostgreSQL is the single system of record ([`packages/db/prisma/schema.prisma`](./packages/db/prisma/schema.prisma)):

- **`documents`** — `id` (slug, e.g. `doc-invoice-001`), `type`, `title`, `current_version_number`. Parent of the logical document.
- **`document_versions`** — `id`, `document_id`, `version_number`, `storage_key`, `file_name`, `file_sha256`, `parsed_text`, `page_count`, `parse_status`, `status`, `last_error`, plus parse lease fields. An immutable snapshot of each uploaded PDF and its extracted text. Prior versions are never overwritten or deleted. Unique on `(document_id, version_number)`.
- **`extraction_jobs`** — `id`, `version_id`, `attempt_number`, `status`, `model_name`, `prompt_text`, `raw_llm_response`, `error_message`, timestamps. One row per attempt, so the full audit trail is preserved (`@@unique([version_id, attempt_number])`).
- **`extraction_leases`** — `job_id` (unique), `lease_owner`, `lease_token`, `lease_expires_at`, `heartbeat_at`. A fencing-token lease table enforcing single-writer commits and enabling automatic crash recovery.
- **`extracted_values`** — `version_id`, `field_name`, `field_type`, `value`, `evidence`, `evidence_hash`, `evidence_start`, `evidence_end`, `is_gap`, `gap_reason`, `review_status`, `carry_over_source_value_id`, `is_changed_from_prev`. `@@unique([version_id, field_name])` is what makes re-extraction idempotent.
- **`value_reviews`** — an append-only review ledger: `extracted_value_id`, `action`, `corrected_value`, `note`, `reviewer_name`, `carried_from_review_id`, `created_at`.

### How versions, values and reviews relate

```text
documents ──1:n──> document_versions ──1:n──> extracted_values ──1:n──> value_reviews
                          │   ▲
                          │   └── extracted_values.carry_over_source_value_id
                          │       (points at the previous version's value)
                          └──1:n──> extraction_jobs ──1:1──> extraction_leases
```

Two decisions matter here:

1. **Corrections live beside the model's output, not on top of it.** `effectiveValue = latestReview.correctedValue ?? extractedValue.value`. The raw LLM extraction stays in the row for auditing while the UI and progress counts use the effective value.
2. **Reviews are append-only.** Changing your mind adds a new `value_reviews` row; nothing is modified or deleted, and a carried-over review points back at the review it came from via `carried_from_review_id`. `extracted_values.carry_over_source_value_id` records which previous-version value a carried/compared value derives from — that is what powers the previous-version diff card.

Each version owns its own `parsed_text`, so evidence validation and highlighting for version N always operate against version N's text, even after version N+1 exists.

---

## Coordination and failure recovery

**The rule:** Redis coordinates work; anything that must survive — extracted values, reviews, parsed text, job outcomes a user can see — lives in Postgres and MinIO.

| Store | Holds | Survives `FLUSHALL` / restart? |
|---|---|---|
| **PostgreSQL 16** | `documents`, `document_versions` (+ `parsed_text`), `extraction_jobs` (outbox), `extraction_leases`, `extracted_values`, `value_reviews` | Yes — system of record |
| **MinIO** | Raw PDF bytes at `documents/{documentId}/v{versionNumber}/{sha256}.pdf` | Yes — durable volume |
| **Redis 7 / BullMQ** | Job dispatch, delayed retries (`moveToDelayed`), lock renewal, Bull Board monitoring | Recoverable — rebuilt from the Postgres outbox and lease expiry |

### Pipeline

1. **API**: PDF → MinIO, `document_versions` row (`status = queued`, `parseStatus = pending`), `201`. No parsing, no LLM.
2. **parser-worker** polls Postgres directly with `SELECT ... FOR UPDATE SKIP LOCKED` and a short parse lease, downloads the PDF from MinIO, extracts text with MuPDF WASM (deterministically releasing `stext`, `page`, `doc`), stores `parsed_text` + `page_count`, inserts a queued `extraction_jobs` outbox row, and best-effort enqueues to BullMQ. Parse failure → `parseStatus = failed`, version `failed`, `last_error` recorded.
3. **worker-supervisor** spawns ephemeral child LLM workers (`fork()`, up to `MAX_LLM_WORKERS`, idle exit after `WORKER_IDLE_TIMEOUT_MS`) by watching queue depth. A child claims the job under a fencing lease, calls Ollama with the JSON-Schema-constrained prompt, then commits values and reviews in a single Postgres transaction that re-checks its `lease_token`.

### Failure handling

- **Worker crash / `SIGKILL` mid-inference** — the lease stops heartbeating and expires (`EXTRACTION_LEASE_TTL_MS`, 90s). The reconciler closes the stalled job and schedules `attempt_number + 1` while `attempt_number < MAX_AUTO_ATTEMPTS` (2); beyond that the version becomes visibly `failed` and retryable.
- **`redis-cli FLUSHALL`** — every job still `queued` in Postgres with no matching BullMQ job is re-enqueued from the outbox; jobs stuck in `extracting` either resume as a new attempt or end up `failed`/retryable. No value, review or visible outcome is lost, and nothing stays stuck.
- **Stale writer (zombie)** — a worker that lost its lease cannot commit: it verifies `lease_token` and `lease_expires_at` inside the same transaction that upserts `extracted_values`, and aborts cleanly otherwise.
- **Duplicate delivery** — already-completed jobs are skipped idempotently, and `@@unique([version_id, field_name])` + `upsert` guarantee one value row per field per version.
- **New version during in-flight extraction** — `v2` is delayed (`moveToDelayed(2000)` + `DelayedError`) until the earlier version leaves `queued`/`extracting`, without consuming a retry attempt. The upload still returns `201` instantly and `v1` is never aborted.

The reconciler runs every `RECONCILER_INTERVAL_MS` (5s) and at boot; lease renewals happen every `EXTRACTION_HEARTBEAT_MS` (20s).

---

## Key design decisions

| Question | Decision | Rationale |
|---|---|---|
| Where do corrections live? | As an annotation beside `extracted_values.value` (`value_reviews.corrected_value`) | Keeps raw model output for auditing, while reviewers and progress counts use `effectiveValue` |
| New version arrives while the previous one is extracting | Accept and parse immediately; delay `v2` extraction until `v1` finishes | Never aborts in-flight work, returns `201` instantly, and makes `v1 → v2` carry-over deterministic |
| What counts as "unchanged evidence"? | Tier 1: SHA-256 of whitespace/punctuation-normalized evidence **plus** the normalized value (deliberately not offsets). Tier 2: identical normalized surrounding source line in both versions | Tolerates added header paragraphs, shifted line numbers and minor LLM quote-boundary jitter without ever declaring a fabricated quote valid |
| Why no Redis queue for parsing? | `parser-worker` claims work straight from Postgres with `FOR UPDATE SKIP LOCKED` and a parse lease | One less place for work to be lost; parsing is CPU/local I/O, so Postgres row locks give exactly-once claiming for free |
| How does the LLM stay honest? | Zod → `z.toJSONSchema()` → Ollama `format`, `temperature: 0`, then deterministic `verifyEvidenceVerbatim` | Output shape is guaranteed by the model API; quotes are guaranteed by our own code. Fabricated quotes degrade to gaps |
| Polling vs. WebSocket/SSE in the UI | TanStack Query polling at 1500ms, active only while a version is `queued` or `extracting` | Zero connection-state bugs across restarts and Redis flushes, and naturally idle when nothing is happening |
| Worker process model | Supervisor + ephemeral child workers (`MAX_LLM_WORKERS=1` by default, idle exit 15s) | No idle pre-warmed processes locally, but scales out cleanly when queue depth grows |
| Authentication / multi-tenancy | Deliberately omitted | Out of scope for the brief; `reviewer_name` defaults to `"reviewer"` |

All of this is discussed at length in [`ARCHITECTURE.md`](./ARCHITECTURE.md) and [`PLAN.md`](./PLAN.md).

---

## Tests and verification

Vitest suites live next to the code they cover:

```bash
npm run test        # turbo run test — every workspace
npm run typecheck   # tsc --noEmit across all workspaces
npm run lint        # same as typecheck for every workspace
```

Per workspace:

| Suite | What it proves | Needs infra? |
|---|---|---|
| [`packages/shared/src/__tests__/shared.test.ts`](./packages/shared/src/__tests__/shared.test.ts) | Fixture loading, JSON Schema/prompt generation, verbatim gate (exact, whitespace-collapsed, hallucination rejection), two-tier carry-over | No — pure unit tests (11 tests) |
| [`apps/api/src/__tests__/`](./apps/api/src/__tests__/) | `/health`, `/schema/fields`, Bull Board, non-PDF rejection, progress/correction helpers | Postgres + Redis + MinIO |
| [`apps/parser-worker/src/__tests__/pdf-parser.test.ts`](./apps/parser-worker/src/__tests__/pdf-parser.test.ts) | Text extraction from all four fixture PDFs; clean rejection of corrupted buffers | No |
| [`apps/worker-supervisor/src/__tests__/integration.test.ts`](./apps/worker-supervisor/src/__tests__/integration.test.ts) | Hallucination guard, idempotency, `v1 → v2` carry-over, and reconciler recovery after a simulated `FLUSHALL` | Postgres + Redis |
| [`packages/db/src/__tests__/db.test.ts`](./packages/db/src/__tests__/db.test.ts) | Deterministic MinIO storage keys; connectivity to Postgres, Redis and MinIO | Postgres + Redis + MinIO |

Bring the stack up with `docker compose up -d` first — the suites that need it fail loudly without Postgres/Redis/MinIO (and Ollama for `/health`).

---

## Configuration

Everything is read from `.env` (see [`.env.example`](./.env.example)); the defaults work with the bundled `docker-compose.yml`.

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | `postgresql://verifier:verifier_dev@localhost:5433/document_verifier` | Postgres host port 5433 avoids clashing with a local 5432 instance |
| `REDIS_URL` | `redis://localhost:6379` | BullMQ connection |
| `MINIO_ENDPOINT` / `MINIO_REGION` / `MINIO_ACCESS_KEY` / `MINIO_SECRET_KEY` / `MINIO_BUCKET` | `http://localhost:9000`, `us-east-1`, `verifier_minio`, `verifier_minio_secret`, `documents` | S3-compatible object storage |
| `OLLAMA_BASE_URL` / `OLLAMA_MODEL` / `OLLAMA_TIMEOUT_MS` | `http://127.0.0.1:11434`, `gemma3:4b`, `120000` | Local LLM; `127.0.0.1` avoids `localhost` → IPv6 `::1` resolution issues |
| `API_HOST` / `API_PORT` / `CORS_ORIGIN` / `MAX_UPLOAD_BYTES` | `0.0.0.0`, `3001`, `http://localhost:5173`, `26214400` | API binding, CORS, 25 MB upload limit |
| `PARSER_POLL_INTERVAL_MS` / `PARSER_LEASE_TTL_MS` | `1000`, `60000` | Parser polling cadence and parse lease TTL |
| `MAX_LLM_WORKERS` / `WORKER_IDLE_TIMEOUT_MS` | `1`, `15000` | Supervisor concurrency and ephemeral worker idle exit |
| `EXTRACTION_LEASE_TTL_MS` / `EXTRACTION_HEARTBEAT_MS` | `90000`, `20000` | Fencing lease TTL and heartbeat interval |
| `RECONCILER_INTERVAL_MS` / `MAX_AUTO_ATTEMPTS` | `5000`, `2` | Recovery sweep cadence and automatic retry ceiling |
| `VITE_API_URL` / `LOG_LEVEL` | `http://localhost:3001`, `info` | Web client API base URL and pino log level |

---

## Troubleshooting

- **`GET /health` returns `degraded_llm`** — Postgres/Redis/MinIO are fine but Ollama is unreachable or the model is missing. Run `ollama serve` and `ollama pull gemma3:4b`.
- **`GET /health` returns `503 unhealthy`** — at least one of Postgres, Redis or MinIO is unreachable; check `docker compose ps` and that `.env` matches the compose ports (Postgres is published on **5433**).
- **`Cannot find module '.../generated/prisma'`** — run `npm run db:generate` (the Prisma client is generated into `packages/db/src/generated/`, which is gitignored).
- **Upload rejected with `Invalid PDF file signature`** — the file is not a real PDF (magic bytes are checked before storage).
- **Version fails with `PDF contains no extractable text`** — image-only/scanned PDFs are intentionally not supported yet (see below).
- **Document stuck in `queued`** — check the parser worker log; every 5s the supervisor reconciler re-enqueues queued jobs and recovers expired leases, so a stuck document should resolve into `extracted` or a visible `failed` + Retry.
- **Ollama calls time out on a slow machine** — raise `OLLAMA_TIMEOUT_MS`, and let the heartbeat (`EXTRACTION_HEARTBEAT_MS` vs `EXTRACTION_LEASE_TTL_MS`) keep the lease alive.

---

## Scoped out and next steps

- **Scanned / image-only PDF OCR** — currently rejected with an explicit `failed` state (`PDF contains no extractable text (possibly scanned image-only PDF)`). Next: render pages with `mupdf` (`page.toPixmap()`) and fall back to `gemma3:4b` vision OCR.
- **Bounding-box highlighting on the PDF** — highlighting today works on the extracted text pane using `[evidenceStart, evidenceEnd]`. Next: use `mupdf` `stext.search()` quads to paint highlights onto the PDF canvas itself.
- **Authentication and multi-tenancy** — omitted on purpose for the brief; `reviewerName` defaults to `"reviewer"`.
- **Multi-page prompt chunking** — one prompt per version right now; long documents will need page/section chunking to stay inside fixed token budgets.
- **List filtering and pagination** — `GET /documents` returns everything; cursor pagination and search are the obvious next step.

---

## Scaling to 10,000+ documents

- Replace single-node local Ollama with an OpenAI-compatible vLLM/inference cluster and raise `MAX_LLM_WORKERS`, or scale `worker-supervisor` replicas horizontally (e.g. KEDA on BullMQ queue depth).
- Add PostgreSQL partial indexes for the hot polling queries: `document_versions(parse_status) WHERE parse_status = 'pending'` and `document_versions(status) WHERE status IN ('queued', 'extracting')`.
- Add cursor-based pagination and search filtering on `GET /documents`, and chunk multi-page PDFs by page/section before extraction.
- Move `parsed_text` out of the hot path if documents grow (object storage with a cached excerpt), and archive old versions' values/reviews.
- Split the parser pool from the API pool and give each worker group its own Redis instance or connection pool with sensible `maxRetriesPerRequest`.

---

## Repository docs

| Document | Contents |
|---|---|
| [`CONTEST_PROBLEM_STATEMENT.md`](./CONTEST_PROBLEM_STATEMENT.md) | The original brief this project answers |
| [`ARCHITECTURE.md`](./ARCHITECTURE.md) | Deep dive: workspace graph, lease protocol, consistency guarantees, failure modes |
| [`PLAN.md`](./PLAN.md) | Implementation plan, API surface, frontend plan, verification plan |
| [`STAGES.md`](./STAGES.md) | Stage-by-stage build log with the commands run and their results |
| [`expected-fields.json`](./expected-fields.json) / [`documents.json`](./documents.json) | Fields to extract per document type, and the seeded sample documents |
| [`invoice-001.pdf`](./invoice-001.pdf), [`invoice-001.v2.pdf`](./invoice-001.v2.pdf), [`lease-excerpt-001.pdf`](./lease-excerpt-001.pdf), [`market-report-excerpt-001.pdf`](./market-report-excerpt-001.pdf) | The four sample PDFs: `v1` is seeded, `invoice-001.v2.pdf` is uploaded by hand to exercise re-extraction |
