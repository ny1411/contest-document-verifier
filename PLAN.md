# Project Plan — Contest Document Verifier

> **Goal**: Build an end-to-end PDF ingestion, LLM-backed extraction (`gemma3:4b` via Ollama), human-in-the-loop review, and version-aware review carry-over system matching [CONTEST_PROBLEM_STATEMENT.md](./CONTEST_PROBLEM_STATEMENT.md) and [expected-fields.json](./expected-fields.json).

---

## 1. Finalized Architecture Decisions

| Layer | Choice | Why |
|---|---|---|
| **Monorepo & Build** | **Turborepo** (`turbo.json`) + npm workspaces | Parallelized task graph (`^build`, `dev`, `test`, `typecheck`, `lint`, `db:*`), cached package builds, unified local & CI orchestration |
| **API Server** | Express 5 + TypeScript + Zod + `multer` | Familiar REST routing, native async error forwarding, strict Zod validation, Express Bull Board |
| **ORM & System of Record** | PostgreSQL 16 + Prisma ORM v7 (`prisma-client` + `@prisma/adapter-pg` + `$queryRaw` for `FOR UPDATE SKIP LOCKED`) | ACID durability for documents, versions, parsed text, jobs, leases, values, and reviews |
| **Blob Storage** | MinIO (`@aws-sdk/client-s3`) | Stores immutable raw PDFs off-DB; S3-compatible API makes cloud migration a config swap |
| **PDF Parsing** | Separate **PDF Parser Worker** polling Postgres (no Redis queue) using `mupdf` (WASM) | Instant uploads; parsing failures become visibly `failed` & retryable; WASM memory cleaned via `.destroy()` |
| **LLM Queue & Coordination** | BullMQ + Redis 7 + `@bull-board/express` | Fast dispatch, automatic lock renewal during long LLM calls, job deduplication, live queue UI |
| **Lease Enforcement** | Dedicated Postgres `extraction_leases` table (`id`, `job_id`, `lease_token`, `lease_expires_at`) | Fencing tokens prevent stale writers; expired leases recover automatically after crashes or Redis `FLUSHALL` |
| **LLM Workers** | Lightweight **Supervisor + On-Demand Ephemeral Child Workers** | Spawns parallel workers dynamically when jobs arrive and exits when idle (no 3–4 pre-warmed idle LLM services) |
| **LLM Provider** | Local Ollama (`gemma3:4b`) + `zod` + `zod-to-json-schema` | Structured JSON Schema output via Ollama `format` parameter, followed by deterministic verbatim evidence checks |
| **Authentication** | **No OAuth** | Matches evaluator API/UI expectations immediately without auth walls; reviews record optional reviewer name (`"reviewer"` default) |
| **Frontend** | React + Vite + TypeScript + Tailwind CSS v4 + TanStack Query + `gsap` + `motion` + `lenis` | Responsive split-pane review UI, conditional polling (`1.5s`) while active, smooth scroll-to-evidence highlighting |

---

## 2. End-to-End System Flow

```mermaid
flowchart TB
    Client["Review UI (React + Vite + GSAP + Motion + Lenis)"] -->|"HTTP REST + Conditional Polling"| API["Express 5 API"]
    API -->|"1. PutObject (raw PDF)"| MinIO[("MinIO Blob Storage")]
    API -->|"2. Tx: Document + Version (status='queued', parse_status='pending')"| PG[("PostgreSQL 16")]

    Parser["PDF Parser Worker (No Redis Queue)"] -->|"Poll: FOR UPDATE SKIP LOCKED (parse_status='pending')"| PG
    Parser -->|"GetObject (raw PDF)"| MinIO
    Parser -->|"Extract text via mupdf"| Parser
    Parser -->|"3. Save parsed_text (keep status='queued') + Create extraction_jobs"| PG
    Parser -->|"4. Fast-path Enqueue jobId"| Redis[("Redis 7 / BullMQ")]

    Supervisor["Worker Supervisor & Reconciler"] <-->|"Sweep un-enqueued queued jobs & expired leases"| PG
    Supervisor -->|"Re-enqueue missing/recovered jobs"| Redis
    Supervisor -->|"Queue depth > 0 -> fork() ephemeral workers (up to MAX_LLM_WORKERS)"| LLMWorker["Ephemeral LLM Worker(s)"]

    Redis -->|"Claim job + Lock renewal"| LLMWorker
    LLMWorker -->|"Acquire/Renew Lease (extraction_leases)"| PG
    LLMWorker -->|"Structured JSON Extraction"| Ollama["Ollama (gemma3:4b)"]
    LLMWorker -->|"Verify verbatim quote + Carry-over diff + Tx write"| PG
```

### Critical Stage Boundaries

1. **Instant Upload (`POST /documents` & `POST /documents/:id/versions`)**:
   - Uploads the PDF binary directly to MinIO (`documents/{docId}/v{version}/{sha256}.pdf`).
   - Writes `document_versions` with `status = 'queued'` and `parse_status = 'pending'` (`parsed_text = NULL`).
   - Returns HTTP `201` immediately. **No PDF parsing and no LLM calls happen on the API thread.**

2. **PDF Parser Worker (No Redis Queue, Lease-Protected Polling)**:
   - Polls Postgres directly (`WHERE parse_status = 'pending' OR (parse_status = 'parsing' AND parse_lease_expires_at < NOW())`) using `SELECT ... FOR UPDATE SKIP LOCKED`.
   - Downloads the PDF from MinIO and extracts text page-by-page using **`mupdf`** (`page.toStructuredText("preserve-whitespace").asText()`), releasing WASM allocations (`stext.destroy()`, `page.destroy()`, `doc.destroy()`) in `finally` blocks.
   - **Status rule**: The parser worker **never sets `document_versions.status` to `'queued'`** — it was already initialized as `'queued'` on upload. Upon parsing success, the parser writes `parsed_text`, `page_count`, and `parse_status = 'parsed'`, creates the `extraction_jobs` row (`status = 'queued'`), and best-effort enqueues it to BullMQ.
   - If `mupdf` fails (corrupt file or unreadable PDF), it sets `parse_status = 'failed'`, `document_versions.status = 'failed'`, and `last_error` so the failure is visible and retryable.

3. **Worker Supervisor, Outbox Reconciler, & On-Demand Spawning**:
   - **Zero Pre-Warmed Idle LLM Workers**: A single lightweight supervisor process monitors BullMQ (`waiting` / `active` counts). Only when extraction jobs are queued does it `fork()` ephemeral child worker processes (up to `MAX_LLM_WORKERS`, configurable via env; default `1`–`2` for single-GPU local `gemma3:4b`, scalable higher for remote LLM endpoints). Workers exit automatically after an idle timeout (e.g., `15s` empty queue).
   - **Outbox & `FLUSHALL` Recovery Loop (runs at boot + every `5s`)**:
     - **Missing Redis Jobs**: Finds `extraction_jobs` with `status = 'queued'` whose `document_versions.parse_status = 'parsed'` and whose `jobId` is absent from BullMQ (e.g., after `redis-cli FLUSHALL` or enqueue failure) -> re-enqueues to BullMQ.
     - **Expired Postgres Leases**: Finds `extraction_jobs` with `status = 'extracting'` whose `extraction_leases.lease_expires_at < NOW()` -> marks the stale job `failed` (`"Lease expired — worker crashed or Redis flushed"`), releases the lease, and either auto-schedules retry attempt `attempt_number + 1` (up to `MAX_AUTO_ATTEMPTS = 2`) or sets `document_versions.status = 'failed'` (visibly retryable — **never stuck**).

4. **In-Flight Version Policy (`v2` Uploaded While `v1` Is Extracting)**:
   - `POST /documents/:id/versions` succeeds immediately and stores `v2` (`status = 'queued'`).
   - **Let `v1` finish**: `v1` is never aborted, overwritten, or deleted.
   - `v2`'s PDF parsing runs independently (`v2.parsed_text` gets populated).
   - When an LLM worker picks up `v2` (`version_number > 1`), it checks if any earlier version (`< v2`) of the same `document_id` still has `status IN ('queued', 'extracting')`. If so, `v2` calls BullMQ `job.moveToDelayed(Date.now() + 2000)` without consuming retry attempts until `v1` finishes (`extracted` or `failed`), guaranteeing deterministic carry-over comparison against `v1`.

---

## 3. Database Schema (PostgreSQL + Prisma)

### Core Tables

1. **`documents`**
   - `id` (`String @id`) — e.g. `"doc-invoice-001"` or generated UUID
   - `type` (`DocumentType`: `invoice | lease | market_report`)
   - `title` (`String`)
   - `currentVersionNumber` (`Int @default(1)`)
   - `createdAt`, `updatedAt`

2. **`document_versions`**
   - `id` (`String @id @default(uuid())`)
   - `documentId` (`String` FK -> `documents.id`)
   - `versionNumber` (`Int`) — `@@unique([documentId, versionNumber])`
   - `storageKey` (`String`) — MinIO object key
   - `fileName` (`String`), `fileSizeBytes` (`Int`), `fileSha256` (`String`)
   - `parsedText` (`String?`) — preserved per version forever
   - `pageCount` (`Int?`)
   - `parseStatus` (`ParseStatus`: `pending | parsing | parsed | failed`)
   - `parseLeaseOwner` (`String?`), `parseLeaseToken` (`String?`), `parseLeaseExpiresAt` (`DateTime?`)
   - `status` (`VersionStatus`: `queued | extracting | extracted | failed`) — **exposed by API**
   - `lastError` (`String?`)
   - `createdAt`, `extractedAt`

3. **`extraction_jobs`**
   - `id` (`String @id @default(uuid())`)
   - `versionId` (`String` FK -> `document_versions.id`)
   - `attemptNumber` (`Int`) — `@@unique([versionId, attemptNumber])`
   - `status` (`JobStatus`: `queued | extracting | completed | failed`)
   - `enqueuedAt` (`DateTime?`)
   - `modelName` (`String`) — `"gemma3:4b"`
   - `promptText` (`String?`) — stored for audit/debug
   - `rawLlmResponse` (`String?`) — stored for audit/debug
   - `errorMessage` (`String?`)
   - `startedAt`, `finishedAt`, `createdAt`

4. **`extraction_leases`** *(dedicated lease table)*
   - `id` (`String @id @default(uuid())`)
   - `jobId` (`String @unique` FK -> `extraction_jobs.id` onDelete Cascade)
   - `leaseOwner` (`String`) — e.g. `worker-{pid}-{hostname}`
   - `leaseToken` (`String`) — fencing UUID checked inside commit transaction
   - `leaseExpiresAt` (`DateTime`) — TTL `90s`, renewed every `20s` by worker heartbeat
   - `heartbeatAt` (`DateTime`)

5. **`extracted_values`**
   - `id` (`String @id @default(uuid())`)
   - `versionId` (`String` FK -> `document_versions.id`)
   - `fieldName` (`String`), `fieldType` (`String`) — **`@@unique([versionId, fieldName])`** (prevents duplicate values under all retry/crash scenarios)
   - `value` (`String?`) — `null` when gap
   - `evidence` (`String?`) — exact verbatim quote from `parsedText`
   - `evidenceHash` (`String?`) — SHA-256 of normalized `evidence`
   - `evidenceStart` (`Int?`), `evidenceEnd` (`Int?`) — exact character offsets in `version.parsedText`
   - `isGap` (`Boolean @default(false)`)
   - `gapReason` (`String?`)
   - `reviewStatus` (`ReviewStatus`: `pending | approved | corrected | carried_over`)
   - `carryOverSourceValueId` (`String?` FK -> `extracted_values.id`)
   - `isChangedFromPrev` (`Boolean @default(false)`)

6. **`value_reviews`**
   - `id` (`String @id @default(uuid())`)
   - `extractedValueId` (`String` FK -> `extracted_values.id`)
   - `action` (`ReviewAction`: `approved | corrected | carried_over`)
   - `correctedValue` (`String?`) — stored beside `extracted_values.value` (original LLM extraction preserved; active effective value = `latestReview.correctedValue ?? extractedValue.value`)
   - `note` (`String?`)
   - `reviewerName` (`String @default("reviewer")`)
   - `carriedFromReviewId` (`String?` FK -> `value_reviews.id`)
   - `createdAt`

---

## 4. Hallucination Defense & Carry-Over Logic

### A. Structured Output + Verbatim Evidence Verification
1. Load [expected-fields.json](./expected-fields.json) at runtime and build a Zod schema per `document.type`:
   - Each expected field outputs `{ value: string | null, evidence: string | null, gap_reason: string | null }`.
   - Convert to JSON Schema via `zod-to-json-schema` (or Zod v4 `z.toJSONSchema()` if on Zod v4) and pass as Ollama's `format` parameter to `POST /api/chat` (`model: "gemma3:4b"`, `temperature: 0`).
2. **Deterministic Verbatim Gate (`verifyEvidenceVerbatim`)**:
   - Never trust `gemma3:4b`'s quote blindly:
     1. Check exact match: `parsedText.indexOf(evidence)`.
     2. If not found verbatim, build a whitespace-collapsed shadow string of `parsedText` with an index map back to raw character indices, and search for whitespace-normalized `evidence` (handles PDF line wraps and multi-space table columns like `Total Due:    $5,230.29` without relaxing any non-whitespace character!).
     3. If still not found, **reject the extraction**: set `value = null`, `evidence = null`, `isGap = true`, `gapReason = "Hallucination guard: cited quote did not appear verbatim in version text"`.
   - If the model legitimately returned `value = null` (e.g., `median_household_income` in [market-report-excerpt-001.pdf](./market-report-excerpt-001.pdf)), store `isGap = true` with `gapReason`.

### B. Version Re-Extraction & Review Carry-Over
When extracting version `N` (`N > 1`):
1. Locate the latest prior `extracted` version `P` (`< N`) for `documentId`.
2. Normalize each evidence quote (`normalizeEvidence(s)`): trim, collapse `\s+` -> `' '`, normalize smart quotes/dashes (no line/byte offsets included so added paragraphs never invalidate unchanged fields!). Compute `evidenceHash = sha256(normalizedEvidence)`.
3. **Unchanged Determination**:
   - **Case 1 (Direct Match)**: `curr.evidenceHash === prev.evidenceHash` and `curr.isGap === prev.isGap` (and `normalizeValue(curr.value) === normalizeValue(prev.value)`).
   - **Case 2 (Quote-Boundary Jitter Resilience)**: If `curr.value === prev.value` (non-null) and the full surrounding source line containing `curr.evidence` in `vN.parsedText` appears **identically** in `vP.parsedText` containing `prev.evidence`, treat the underlying evidence as unchanged.
4. **Apply Outcome**:
   - **Unchanged & Previously Reviewed** (`approved | corrected | carried_over`): Create a carried-over `ValueReview` pointing to `prevReview.id` (preserving `correctedValue` and `note`) and set `curr.reviewStatus = 'carried_over'`.
   - **Changed**: Set `curr.reviewStatus = 'pending'`, `curr.isChangedFromPrev = true`, and `curr.carryOverSourceValueId = prev.id` so the UI displays the previous version's extracted value, evidence, and review right beside the new value.
   - Verified mentally against [invoice-001.pdf](./invoice-001.pdf) -> [invoice-001.v2.pdf](./invoice-001.v2.pdf): `invoice_number`, `issue_date`, and `vendor_name` carry over despite shifted line positions; `due_date` and `total_amount` return to `pending` with `v1` diffs shown.

---

## 5. API Endpoints (`apps/api`)

| Method & Path | Purpose |
|---|---|
| `GET /health` | DB, Redis, MinIO, Ollama readiness check |
| `GET /schema/fields` | Returns field definitions from `expected-fields.json` |
| `GET /documents` | Lists all documents with latest version number, status, and review progress summary |
| `POST /documents` | Multipart PDF upload (`file`, `type`, optional `title`, `id`) -> MinIO + Postgres `queued` -> instant `201` |
| `POST /documents/:id/versions` | Multipart PDF upload for next version -> increments `currentVersionNumber`, preserves all prior versions |
| `GET /documents/:id` | Returns doc metadata, all version summaries, active/requested `?version=N`, `parsedText`, extracted values + prior version diff + review, and `lastError` |
| `GET /documents/:id/versions/:version/pdf` | Streams raw PDF from MinIO for side-by-side preview |
| `POST /documents/:id/versions/:version/retry` | Creates new retry job for a `failed` version (re-runs parse if `parseStatus === 'failed'`, else re-queues LLM job) |
| `POST /values/:id/review` | Body `{ action: 'approve' \| 'correct', correctedValue?, note?, reviewerName? }` |
| `GET /documents/:id/progress` | Counts `{ versionNumber, status, total, pending, approved, corrected, carriedOver, gaps }` |
| `GET /admin/queues` | `@bull-board/express` live queue inspector |

---

## 6. Frontend Plan (`apps/web`)

1. **Documents List (`/`)**:
   - Instant 5-second overview: title, type chip, active version (`v1`, `v2`), status pill (`queued`, `extracting`, `extracted`, `failed`), review completion progress bar (`pending` / `approved` / `corrected` / `carriedOver` / `gaps`), and **Retry** button on `failed` versions.
   - Conditional TanStack Query polling (`1500ms`) active **only** while at least one document is `queued` or `extracting`.
2. **Upload New Document (`/upload`)**:
   - Document type selector generated from `/schema/fields`, optional title, PDF drag-and-drop uploader, immediate navigation to `/documents/:id`.
3. **Document Detail & Review Workstation (`/documents/:id`)**:
   - Top bar: Version selector (`v1`, `v2`, ...) preserving old versions, inline **"Upload New Version"** action right inside the detail page, filter pills (`All`, `Needs Review`, `Carried Over`, `Changed`, `Gaps`), and progress meter.
   - Split-pane view:
     - **Left Pane**: Review cards showing field name, extracted value (or visible **Gap** card + reason), verbatim evidence excerpt, `Approve` / `Correct (value + optional note)` actions, `Carried Over` badge, and side-by-side **Previous Version Value & Review Diff** when changed.
     - **Right Pane**: Full `parsedText` for the selected version (plus optional PDF viewer tab). Clicking any field card scrolls smoothly to and highlights `evidenceStart..evidenceEnd`.
4. **Motion & Scroll Stack**:
   - **Lenis** at root (`data-lenis-prevent` on internal split panes so pane scrollbars work naturally).
   - **Motion (`motion/react`)** for layout tab transitions (`layoutId`) and review status transitions.
   - **GSAP** for staggered entrance and quote highlight pulse animations (honoring `prefers-reduced-motion`).

---

## 7. Monorepo Structure (Turborepo)

> Orchestrated via **Turborepo** (`turbo.json`) over npm workspaces (`apps/*`, `packages/*`). Internal packages compile to `dist/` (`^build` dependency graph) so every app runs seamlessly in both `turbo dev` and production `turbo build` modes.

```text
contest-document-verifier/
├── CONTEST_PROBLEM_STATEMENT.md
├── documents.json
├── expected-fields.json
├── invoice-001.pdf
├── invoice-001.v2.pdf
├── lease-excerpt-001.pdf
├── market-report-excerpt-001.pdf
├── PLAN.md
├── ARCHITECTURE.md
├── STAGES.md
├── README.md
├── docker-compose.yml
├── .env.example
├── package.json                  # npm workspaces root + Turborepo scripts
├── turbo.json                    # Turborepo pipeline (build, dev, typecheck, test, lint, db:*)
├── tsconfig.base.json            # Shared strict TypeScript config
├── packages/
│   ├── shared/                   # expected-fields loader, Zod schemas, verbatim verifier, carry-over matcher
│   └── db/                       # Prisma v7 schema, migrations, client singleton, MinIO S3 helper, seed script (v1 only)
└── apps/
    ├── api/                      # Express 5 + TypeScript + Zod + Multer + Bull Board + Swagger/OpenAPI
    ├── parser-worker/            # Postgres poll worker + mupdf WASM parser (no Redis queue)
    ├── worker-supervisor/        # Outbox/Lease reconciler + dynamic child LLM worker spawner + Ollama gemma3:4b runner
    └── web/                      # React + Vite + Tailwind v4 + TanStack Query + GSAP + Motion + Lenis
```

---

## 8. Beyond-Scope Enhancements & Scale Notes (Future Roadmap)

- **Scanned / Image-Only PDF OCR**: If `mupdf` returns empty `parsedText` on a scanned PDF, render pages via `mupdf` (`page.toPixmap()`) and pass page images to Ollama `gemma3:4b`'s native vision capability (or `tesseract.js`) as a fallback.
- **Visual PDF Coordinate Highlighting**: Use `mupdf`'s `stext.search(evidence)` to return exact PDF page quads and draw bounding-box highlights directly over the rendered PDF preview.
- **At 10,000+ Documents**: Move from single-node local Ollama to vLLM / cloud structured-output APIs with `MAX_LLM_WORKERS` auto-scaled via KEDA on BullMQ queue depth; add PostgreSQL partial indexes on `(parse_status) WHERE parse_status = 'pending'` and `(status) WHERE status IN ('queued', 'extracting')`; split multi-page PDFs by section/page chunks before extraction.

---

## 9. Verification Plan

1. **Automated Unit & Integration Tests (`Vitest`)**:
   - `mupdf` parsing output on all 4 fixture PDFs (`invoice-001.pdf`, `invoice-001.v2.pdf`, `lease-excerpt-001.pdf`, `market-report-excerpt-001.pdf`).
   - Verbatim hallucination guard (exact match, multiline line-wrap match, fabricated quote -> gap).
   - Carry-over engine on `invoice-001` v1 -> v2 (verifying 3 carried over, 2 pending with v1 comparison).
   - Idempotency test (running extraction twice for one `versionId` produces zero duplicate values).
   - Redis `FLUSHALL` recovery test (clearing Redis mid-extraction -> reconciler recovers via Postgres leases; zero stuck/lost versions).
2. **End-to-End Flow (`Playwright` / Manual Verification)**:
   - Seed v1 documents from `documents.json` -> verify `market-report-excerpt-001.pdf` flags `median_household_income` as a **gap**.
   - Approve/correct `doc-invoice-001` v1 in UI -> upload `invoice-001.v2.pdf` inside detail page -> verify live status transition (`queued -> extracting -> extracted`), 3 carried-over fields, 2 newly pending fields, and intact `v1` history.
   - Upload `v2` while `v1` is still `extracting` -> verify `v1` finishes cleanly and `v2` runs carry-over afterwards.
