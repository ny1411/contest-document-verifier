# Contest Document Verifier

End-to-end PDF ingestion, local LLM structured extraction (`gemma3:4b` via Ollama), verbatim evidence verification, human-in-the-loop review, and version-aware review carry-over built as a **Turborepo** TypeScript monorepo.

---

## 1. Quick Start & What to Click First

### Prerequisites
- **Node.js** `>= 22` & **npm** `>= 10`
- **Docker** (PostgreSQL 16, Redis 7, MinIO)
- **Ollama** running locally on `http://localhost:11434` with `gemma3:4b` pulled (`ollama pull gemma3:4b`)

### Setup & Run
```bash
# 1. Install all workspace dependencies
npm install

# 2. Configure environment (defaults work out of the box with docker-compose.yml)
cp .env.example .env

# 3. Start PostgreSQL 16 (port 5433), Redis 7 (port 6379), and MinIO (ports 9000/9001)
docker compose up -d

# 4. Generate Prisma client, apply migrations, and seed v1 documents from documents.json
npm run db:generate
npm run db:migrate
npm run db:seed

# 5. Start all services concurrently via Turborepo (API, Parser Worker, Worker Supervisor, Web UI)
npm run dev
```

- **Web UI**: [http://localhost:5173](http://localhost:5173)
- **Express 5 API & Health**: [http://localhost:3001/health](http://localhost:3001/health)
- **Bull Board Queue Monitor**: [http://localhost:3001/admin/queues](http://localhost:3001/admin/queues)
- **MinIO Console**: [http://localhost:9001](http://localhost:9001) (`verifier_minio` / `verifier_minio_secret`)

### What to Click First
1. Open [http://localhost:5173](http://localhost:5173). You will see the three seeded v1 documents (`doc-invoice-001`, `doc-lease-001`, `doc-report-001`) transition automatically from `queued` -> `extracting` -> `extracted`.
2. Open **Market report excerpt — Eastport Rental Market, Q3** (`doc-report-001`) and confirm `median_household_income` is surfaced cleanly as a **Gap** with an explicit reason (never guessed).
3. Open **Invoice — Meridian Office Supplies** (`doc-invoice-001`). Click any verbatim quote on the left pane to highlight and scroll to its exact passage in the right pane. **Approve** `invoice_number`, `issue_date`, `due_date`, `total_amount`, and **Correct** `vendor_name` (with an optional note).
4. In the top header of `doc-invoice-001`, click **Upload v2** and select [invoice-001.v2.pdf](./invoice-001.v2.pdf).
5. Watch `v2` extract asynchronously: `invoice_number`, `issue_date`, and `vendor_name` automatically **Carry Over** their v1 reviews (including your correction & note), while `due_date` and `total_amount` return to **Pending** with a side-by-side **Previous Version (`v1`) Diff** card. Switch between `v1` and `v2` in the version selector to verify `v1` remains completely intact.

---

## 2. Turborepo Architecture

```text
apps/
├── api/                 # Express 5 REST API + Multer + Zod validation + Bull Board
├── parser-worker/       # Postgres FOR UPDATE SKIP LOCKED polling + MuPDF WASM text extraction
├── worker-supervisor/   # Outbox/lease reconciler + ephemeral child LLM workers (Ollama gemma3:4b)
└── web/                 # React + Vite + Tailwind v4 + TanStack Query + Motion + GSAP + Lenis
packages/
├── shared/              # expected-fields loader, Zod/JSON schemas, verbatim gate, carry-over matcher
└── db/                  # Prisma v7 (@prisma/adapter-pg), migrations, MinIO S3 storage, BullMQ queue, v1 seed
```

See [PLAN.md](./PLAN.md), [ARCHITECTURE.md](./ARCHITECTURE.md), and [STAGES.md](./STAGES.md) for detailed design and stage-by-stage verification logs.

---

## 3. Database Schema & Version/Value/Review Model

PostgreSQL is the single system of record (`packages/db/prisma/schema.prisma`):

- `documents` (`id`, `type`, `title`, `current_version_number`) -> parent logical document.
- `document_versions` (`id`, `document_id`, `version_number`, `storage_key`, `parsed_text`, `page_count`, `parse_status`, `status`, `last_error`) -> immutable snapshot of each uploaded PDF and its extracted text. Prior versions are never overwritten or deleted.
- `extraction_jobs` (`id`, `version_id`, `attempt_number`, `status`, `model_name`, `prompt_text`, `raw_llm_response`) -> full audit/debug history per extraction attempt (`@@unique([version_id, attempt_number])`).
- `extraction_leases` (`job_id` unique, `lease_owner`, `lease_token`, `lease_expires_at`, `heartbeat_at`) -> fencing-token lease table enforcing single-writer commits and automatic crash recovery.
- `extracted_values` (`id`, `version_id`, `field_name`, `value`, `evidence`, `evidence_hash`, `evidence_start`, `evidence_end`, `is_gap`, `gap_reason`, `review_status`, `carry_over_source_value_id`, `is_changed_from_prev`) -> `@@unique([version_id, field_name])` prevents duplicate field rows across retries, restarts, or recovery sweeps.
- `value_reviews` (`id`, `extracted_value_id`, `action`, `corrected_value`, `note`, `reviewer_name`, `carried_from_review_id`, `created_at`) -> append-only review ledger. **Corrections live beside the original LLM extraction** (`effectiveValue = latestReview.correctedValue ?? extractedValue.value`) so original model output is preserved for auditing.

---

## 4. Coordination: Redis vs. PostgreSQL & Failure Recovery

- **PostgreSQL + MinIO (Durable)**: Raw PDFs (MinIO), `document_versions`, `parsed_text`, `extraction_jobs`, `extraction_leases`, `extracted_values`, and `value_reviews`.
- **Redis / BullMQ (Ephemeral Dispatch)**: Fast job delivery, `moveToDelayed` sequencing, worker lock renewal, and Bull Board monitoring.
- **No Redis Queue for Parsing**: `apps/parser-worker` polls PostgreSQL directly using `SELECT ... FOR UPDATE SKIP LOCKED`, downloads the PDF from MinIO, parses text with `mupdf` WASM (releasing `stext`, `page`, and `doc` deterministically), stores `parsed_text`, writes an `extraction_jobs` outbox row, and best-effort enqueues to BullMQ.
- **`FLUSHALL` & Crash Recovery**: Every `5s` (and at boot), `apps/worker-supervisor`'s reconciler:
  1. Re-enqueues any `extraction_jobs` (`status = 'queued'`) whose `jobId` is missing from BullMQ (e.g., after `redis-cli FLUSHALL`).
  2. Expires stale `extraction_leases` (`lease_expires_at < NOW()`), closes the stalled job, and schedules `attemptNumber + 1` (up to `MAX_AUTO_ATTEMPTS = 2`) or transitions the version to visibly `failed` & retryable.
  3. Commits inside `extracted_values` verify the worker's fencing `lease_token` inside the same Postgres transaction before `upsert`ing values.

---

## 5. Open Design Decisions & Trade-offs

| Decision | Choice | Rationale |
|---|---|---|
| **Correction model** | Annotation beside `extracted_values.value` (`value_reviews.corrected_value`) | Preserves raw LLM output for debugging/auditing while serving `effectiveValue` cleanly to reviewers |
| **In-flight `v2` while `v1` is extracting** | Queue & parse `v2` immediately; delay `v2` extraction (`moveToDelayed(2000)`) until `v1` finishes | Never aborts `v1`, responds `201` instantly, and guarantees deterministic `v1 -> v2` carry-over |
| **Unchanged evidence definition** | Tier 1: SHA-256 of whitespace/punctuation-normalized `evidence` + matching normalized value (no offsets!). Tier 2: identical surrounding source line in `vN` and `vP` | Survives added header paragraphs, shifted line numbers, and minor LLM quote-boundary jitter without false invalidations |
| **UI updates** | Conditional TanStack Query polling (`1500ms` while any version is `queued` or `extracting`, disabled when idle) | Zero WebSocket/SSE connection state bugs on restart; simple, reliable, and responsive |
| **Hallucination defense** | Zod JSON Schema -> Ollama `format` (`temperature: 0`) + deterministic `verifyEvidenceVerbatim` (exact + whitespace-collapsed shadow offset map) | Tolerates PDF line-wraps/column spaces without relaxing non-whitespace characters; fabricated quotes become `isGap = true` |
| **LLM worker model** | Supervisor + ephemeral child workers (`fork`, idle exit after `15s`, `MAX_LLM_WORKERS=1` default) | Avoids idle pre-warmed workers while scaling cleanly when queued jobs arrive |

---

## 6. What Was Scoped Out & Next Steps

- **Scanned / Image-Only PDF OCR**: Currently rejects image-only PDFs with an explicit `failed` error (`no extractable text`). Next: render pages with `mupdf` (`page.toPixmap()`) and run Ollama `gemma3:4b` vision OCR as a fallback.
- **PDF Bounding-Box Overlay**: Highlighting currently operates on the extracted text pane using `[evidenceStart, evidenceEnd]`. Next: use `mupdf` `stext.search()` quads to paint highlight overlays directly on the PDF canvas.
- **Authentication & Multi-Tenancy**: Intentionally omitted per brief (`reviewerName` defaults to `"reviewer"`).

---

## 7. Scaling to 10,000+ Documents

- Replace single-node local Ollama with an OpenAI-compatible vLLM / inference cluster and raise `MAX_LLM_WORKERS` (or horizontally scale `worker-supervisor` replicas via KEDA on BullMQ queue depth).
- Add PostgreSQL partial indexes on `document_versions(parse_status) WHERE parse_status = 'pending'` and `document_versions(status) WHERE status IN ('queued', 'extracting')`.
- Add cursor-based pagination and search filtering on `GET /documents`, and chunk multi-page PDFs by page/section before LLM extraction so prompts stay within fixed token budgets.
