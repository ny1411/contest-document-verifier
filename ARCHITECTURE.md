# Architecture Deep-Dive — Contest Document Verifier

This document details the engineering architecture, failure modes, consistency guarantees, and Turborepo workspace boundaries of the **Contest Document Verifier**.

---

## 1. Turborepo Workspace & Dependency Graph

The repository uses **Turborepo** atop npm workspaces (`apps/*`, `packages/*`) with compiled internal packages (`tsc` -> `dist/`) for deterministic caching and clean ESM execution across Node 22 and Vite.

```mermaid
flowchart BT
    Shared["@verifier/shared\n(Zod schemas, Verbatim Gate, Carry-Over)"]
    DB["@verifier/db\n(Prisma v7, PostgreSQL Pool, MinIO S3, Seed)"]
    API["@verifier/api\n(Express 5 REST, Multer Upload, Bull Board)"]
    Parser["@verifier/parser-worker\n(Postgres SKIP LOCKED Poll + MuPDF WASM)"]
    Supervisor["@verifier/worker-supervisor\n(Outbox Reconciler + Ephemeral LLM Workers)"]
    Web["@verifier/web\n(React + Vite + Tailwind v4 + TanStack Query)"]

    DB --> Shared
    API --> Shared
    API --> DB
    Parser --> Shared
    Parser --> DB
    Supervisor --> Shared
    Supervisor --> DB
    Web --> API
```

### Turborepo Pipeline (`turbo.json`)

| Task | `dependsOn` | Cached | Notes |
|---|---|---|---|
| `db:generate` | `^db:generate` | Yes | Generates Prisma Client into `packages/db/src/generated/prisma` |
| `build` | `^build`, `db:generate` | Yes | Compiles packages before apps (`dist/**`) |
| `typecheck` | `^build`, `db:generate` | Yes | Runs `tsc --noEmit` across every workspace |
| `test` | `^build`, `db:generate` | Yes | Runs Vitest suites (`packages/shared`, integration tests) |
| `lint` | `^build` | Yes | Runs package-level linting/checks |
| `dev` | `^build`, `db:generate` | No (`persistent: true`) | Launches API, Parser Worker, Worker Supervisor, and Web concurrently |

---

## 2. System of Record vs. Coordination Boundary

A core invariant of the system is the strict separation between **durable state** and **ephemeral work coordination**:

| Store | Responsibility | Survives Total Loss / Flush? |
|---|---|---|
| **PostgreSQL 16** | System of record: `documents`, `document_versions` (including `parsedText`, `parseStatus`, `status`, `lastError`), `extraction_jobs` (prompt, raw LLM output, attempts), `extraction_leases` (fencing tokens + expiry), `extracted_values`, `value_reviews`. | Yes — primary durable source of truth |
| **MinIO (S3)** | Immutable raw PDF bytes keyed by `documents/{docId}/v{versionNumber}/{sha256}.pdf`. | Yes — durable object volume |
| **Redis 7 (BullMQ)** | Ephemeral job dispatch, delayed retry scheduling (`moveToDelayed`), Bull Board monitoring, and worker lock signals. | **Recoverable if flushed (`FLUSHALL`)** — Postgres outbox + lease expiration reconstructs all pending work |

### Why PDF Parsing Polls Postgres (No Redis Queue)

1. `POST /documents` and `POST /documents/:id/versions` write the PDF to MinIO, insert `document_versions` (`status = 'queued'`, `parseStatus = 'pending'`), and immediately return HTTP `201`.
2. `apps/parser-worker` polls PostgreSQL directly using `SELECT ... FOR UPDATE SKIP LOCKED` with a short parse lease (`parseLeaseOwner`, `parseLeaseToken`, `parseLeaseExpiresAt`).
3. If `mupdf` fails (corrupted PDF, empty/invalid binary), the parser marks `parseStatus = 'failed'`, `document_versions.status = 'failed'`, and records `lastError`.
4. If `mupdf` succeeds, it saves `parsedText` and `pageCount`, flips `parseStatus = 'parsed'`, inserts an `extraction_jobs` row (`status = 'queued'`), and performs a best-effort push to BullMQ (`extraction` queue, `jobId = extractionJob.id`).

---

## 3. Fencing Leases, Ephemeral Workers, & `FLUSHALL` Recovery

### Ephemeral Child Worker Spawning (`apps/worker-supervisor`)

- Instead of keeping heavy pre-warmed LLM worker processes idle, the supervisor runs a lightweight Node controller:
  - Inspects BullMQ queue counts (`waiting + active + delayed`) every `1s` (and immediately on wakeup).
  - Spawns child LLM worker processes (`fork()` / child Node process) up to `MAX_LLM_WORKERS` (default `1` for local single-GPU Ollama `gemma3:4b`, configurable higher for remote APIs).
  - Child workers exit cleanly after `WORKER_IDLE_TIMEOUT_MS` (default `15000ms`) with no active/waiting jobs.

### Fencing Token Protocol (`extraction_leases`)

1. When an LLM worker picks up BullMQ job `jobId`, it attempts an atomic Postgres transaction:
   - Verifies `extraction_jobs.status IN ('queued', 'extracting')`.
   - Claims or updates `extraction_leases` with a fresh `leaseToken` (UUID), `leaseOwner`, and `leaseExpiresAt = NOW() + 90s`.
   - Sets `extraction_jobs.status = 'extracting'`, `document_versions.status = 'extracting'`.
2. During the Ollama `gemma3:4b` inference call, a heartbeat renews `leaseExpiresAt` every `20s` **only if `leaseToken` still matches**.
3. Before persisting `extracted_values` and `value_reviews`, the worker executes inside a single Postgres `SERIALIZABLE` / row-locked transaction:
   - Confirms `extraction_leases.leaseToken === myLeaseToken` and `leaseExpiresAt > NOW()`.
   - If another worker superseded or recovered the lease, the stale writer aborts cleanly without touching `extracted_values`.
   - Uses `INSERT ... ON CONFLICT (version_id, field_name) DO UPDATE` (Prisma `upsert`) so duplicate execution never duplicates rows.

### Outbox & `FLUSHALL` Reconciliation Loop (Boot + Every `5s`)

1. **Missing BullMQ Jobs**: Queries `extraction_jobs` where `status = 'queued'` and `document_versions.parse_status = 'parsed'`. Checks BullMQ for `job.id`; if missing (e.g., after `redis-cli FLUSHALL` or transient enqueue error), re-adds the job idempotently (`jobId: job.id`).
2. **Expired Active Leases**: Queries `extraction_jobs` where `status = 'extracting'` joined with `extraction_leases` where `lease_expires_at < NOW()` (or missing lease). Marks the stalled job `failed` (`"Lease expired — worker crashed or Redis flushed"`), deletes the stale lease, and:
   - If `attemptNumber < MAX_AUTO_ATTEMPTS` (default `2`), inserts `attemptNumber + 1` (`status = 'queued'`) and enqueues it automatically.
   - Otherwise marks `document_versions.status = 'failed'` with `lastError` so a human can click **Retry** in the UI.

---

## 4. In-Flight Version Policy (`v2` Uploaded While `v1` Is Extracting)

- Uploading `v2` while `v1` is `queued` or `extracting` **succeeds immediately** (`201 Created`).
- `v1` is **never aborted or overwritten**.
- `v2` is parsed independently by `parser-worker` so `v2.parsedText` is ready quickly.
- When an LLM worker picks up `v2` (`versionNumber > 1`), it checks PostgreSQL for any prior version (`versionNumber < v2.versionNumber`) of the same `documentId` whose `status IN ('queued', 'extracting')`.
- If an earlier version is still in flight, the worker calls BullMQ `await job.moveToDelayed(Date.now() + 2000, token)` and throws `new DelayedError()`, preserving retry attempts until `v1` reaches `extracted` or `failed`. This guarantees deterministic carry-over comparison against `v1`.

---

## 5. Hallucination Defense & Carry-Over Engine (`packages/shared`)

### Structured Output + Verbatim Gate

1. Field specs are loaded dynamically from `expected-fields.json` (by document type `invoice | lease | market_report`).
2. Zod schemas generate a strict JSON Schema passed in Ollama's `/api/chat` `format` field (`temperature: 0`, `stream: false`).
3. `verifyEvidenceVerbatim(parsedText, evidence)`:
   - Checks exact substring match first (`parsedText.indexOf(evidence)`).
   - Falls back to a **whitespace-collapsed shadow map**: maps collapsed single-space text back to exact character indices `[evidenceStart, evidenceEnd]` in raw `parsedText` — tolerating PDF line wraps and tabular padding without altering any non-whitespace character.
   - If no match exists, the extracted value is **rejected**: stored as `isGap = true`, `value = null`, `evidence = null`, `gapReason = "Hallucination guard: cited quote did not appear verbatim in version text"`.

### Review Carry-Over (`vN` vs latest prior `extracted` version `vP`)

1. `normalizeEvidence(str)`: trims, collapses `\s+` -> `' '`, normalizes curly quotes/dashes, hashes with SHA-256 (`evidenceHash`).
2. **Unchanged Match**:
   - **Direct Match**: `curr.evidenceHash === prev.evidenceHash && curr.isGap === prev.isGap && normalizeValue(curr.value) === normalizeValue(prev.value)`.
   - **Quote-Boundary Jitter Resilience**: If `curr.value` and `prev.value` match (non-null) and the full surrounding source line containing `curr.evidence` in `vN.parsedText` appears identically in `vP.parsedText` containing `prev.evidence`, treat as unchanged.
3. **Carry-Over Application**:
   - **Unchanged + Previously Reviewed** (`approved | corrected | carried_over`): Copies a `ValueReview` with `action = 'carried_over'`, `carriedFromReviewId = prevLatestReview.id`, preserving `correctedValue` and `note`, and sets `curr.reviewStatus = 'carried_over'`.
   - **Changed**: Sets `curr.reviewStatus = 'pending'`, `curr.isChangedFromPrev = true`, `curr.carryOverSourceValueId = prev.id`.
   - **Unchanged + Previously Pending**: Sets `curr.reviewStatus = 'pending'`, `curr.isChangedFromPrev = false`.

---

## 6. Production-Readiness Safeguards

- **Strict PDF Upload Validation**: Verifies `%PDF-` magic header, file size limits (`MAX_UPLOAD_BYTES`), and supported `document.type` keys from `expected-fields.json`.
- **Immutable Audit Trail**: Every `extraction_jobs` row saves `promptText` and `rawLlmResponse`; every `value_reviews` row appends to a review history ledger while preserving the raw LLM extraction (`extracted_values.value`) beside `correctedValue`.
- **WASM Resource Hygiene**: `mupdf` `StructuredText`, `Page`, and `Document` objects are deterministically `.destroy()`ed inside `finally` blocks.
- **Graceful Shutdown (`SIGINT` / `SIGTERM`)**: Express HTTP server, BullMQ queues/workers, Prisma pools, and child processes drain cleanly without leaving dangling leases.
- **Observability**: Pino structured JSON logging with request/status timing, Bull Board (`/admin/queues`), and `/health` dependency probes (Postgres, Redis, MinIO, Ollama).
