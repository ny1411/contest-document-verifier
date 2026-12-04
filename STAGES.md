# Implementation Stages — Contest Document Verifier

> Stage-by-stage engineering log documenting architecture updates, Turborepo monorepo scaffolding, Docker & Ollama integration, Express 5 API migration, implementation details, and observed verification results.

---

## Stage 1: Documentation Alignment & Architecture Specification
- **Status**: Completed
- **Scope**:
  - Incorporate **Turborepo** (`turbo.json`) across project plans and architecture specs before scaffolding.
  - Document system-of-record boundaries, fencing-token leases, outbox reconciliation, in-flight version policy, verbatim anti-hallucination guard, and carry-over rules.
- **Files Created / Updated**:
  - Updated [PLAN.md](./PLAN.md)
  - Created [ARCHITECTURE.md](./ARCHITECTURE.md)
  - Created [STAGES.md](./STAGES.md)

---

## Stage 2: Turborepo Monorepo Bootstrap & Docker Infrastructure
- **Status**: Completed
- **Scope**:
  - Configure npm workspaces (`apps/*`, `packages/*`) orchestrated by **Turborepo** (`turbo.json`, `tsconfig.base.json`).
  - Provision PostgreSQL 16 (port `5433` to avoid host port `5432` conflicts), Redis 7 (`appendonly yes` on `6379`), and MinIO (`cgr.dev/chainguard/minio:latest` on `9000` / `9001`).
  - Configure `.env` / `.env.example` with `OLLAMA_BASE_URL="http://127.0.0.1:11434"` (avoiding Windows Node 22 IPv6 `::1` localhost lookup issues against IPv4-bound Ollama).
- **Files Created / Updated**:
  - [package.json](./package.json), [turbo.json](./turbo.json), [tsconfig.base.json](./tsconfig.base.json), [.gitignore](./.gitignore), [.env.example](./.env.example), [docker-compose.yml](./docker-compose.yml)
- **Verification**:
  - `docker compose up -d` started `verifier-postgres`, `verifier-redis`, and `verifier-minio` cleanly; MinIO `/minio/health/live` returned HTTP `200`.

---

## Stage 3: Shared Domain Core (`packages/shared`)
- **Status**: Completed
- **Scope**:
  - Runtime loaders for [expected-fields.json](./expected-fields.json) and [documents.json](./documents.json) supporting both root and `fixtures/` paths.
  - Dynamic Zod + `z.toJSONSchema()` generator and verbatim-enforcing system/user prompt builder for Ollama `gemma3:4b`.
  - Deterministic `verifyEvidenceVerbatim` with raw substring check + whitespace-collapsed shadow offset mapping (`[evidenceStart, evidenceEnd]`).
  - Canonical `normalizeEvidence`, `sha256` `computeEvidenceHash`, and two-tier `evaluateCarryOver` (exact hash + surrounding-line jitter resilience).
- **Files Created**:
  - `packages/shared/src/{types,config-loader,extraction-schema,verbatim,carry-over,index}.ts`
  - `packages/shared/src/__tests__/shared.test.ts`
- **Verification**:
  - `11/11` Vitest tests passing in `@verifier/shared`.

---

## Stage 4: Database, Storage & Seed Layer (`packages/db`)
- **Status**: Completed
- **Scope**:
  - Prisma v7 schema (`prisma-client` generator + `@prisma/adapter-pg`) defining `documents`, `document_versions`, `extraction_jobs`, `extraction_leases`, `extracted_values` (`@@unique([versionId, fieldName])`), and `value_reviews`.
  - Initial SQL migration `20261204084710_init` applied cleanly to Docker PostgreSQL 16.
  - MinIO S3 client wrapper (`ensureBucket`, `uploadPdfBuffer`, `downloadPdfBuffer`, `getPdfObjectStream`, `checkMinioHealth`) and BullMQ/Redis factory (`createExtractionQueue`, `enqueueExtractionJob`).
  - Idempotent v1 seed script (`packages/db/src/seed.ts`) seeding only version 1 of the three manifest documents.
- **Files Created**:
  - `packages/db/prisma/schema.prisma`, `packages/db/prisma.config.ts`, `packages/db/src/{env,client,storage,queue,seed,index}.ts`
  - `packages/db/src/__tests__/db.test.ts`
- **Verification**:
  - `2/2` Vitest tests passing against live Docker Postgres, Redis, and MinIO; `npm run db:seed` seeded 3 v1 documents cleanly.

---

## Stage 5: Backend Services (`apps/api`, `apps/parser-worker`, `apps/worker-supervisor`)
- **Status**: Completed
- **Scope**:
  - **`apps/parser-worker`**: Polls Postgres directly (`FOR UPDATE SKIP LOCKED`, no Redis parse queue), downloads PDF from MinIO, parses text page-by-page using `mupdf` WASM with deterministic `.destroy()` cleanup, persists `parsedText` + `extraction_jobs` atomically, and best-effort enqueues BullMQ jobs.
  - **`apps/worker-supervisor`**: Outbox & expired-lease reconciler (boot + every `5s`), dynamic child worker spawner (`fork()`, `MAX_LLM_WORKERS=1`, idle exit after `15s`), fencing-token lease heartbeats, `moveToDelayed` in-flight prior-version serialization, Ollama `gemma3:4b` structured extraction, verbatim gate, and carry-over commit transaction.
  - **`apps/api`**: Migrated from Fastify to **Express 5** (`express`, `cors`, `multer`, `@bull-board/express` at `/admin/queues`, Zod request validation, Pino request logging, `/health` probes, and all REST routes).
- **Files Created / Updated**:
  - `apps/parser-worker/src/{pdf-parser,poller,index}.ts` and `__tests__/pdf-parser.test.ts`
  - `apps/worker-supervisor/src/{ollama-client,processor,reconciler,worker-child,supervisor}.ts` and `__tests__/integration.test.ts`
  - `apps/api/src/{helpers,server,index}.ts`, `routes/documents.ts`, and `__tests__/{helpers,api}.test.ts`
- **Verification**:
  - `@verifier/parser-worker`: `2/2` tests (all 4 sample PDFs + corrupt PDF error handling).
  - `@verifier/worker-supervisor`: `2/2` Postgres/Redis integration tests (hallucination guard, duplicate-run idempotency, `v1->v2` carry-over, expired lease + `FLUSHALL` reconciler).
  - `@verifier/api`: `7/7` unit & Express endpoint tests (`/health`, `/schema/fields`, `/admin/queues`, multipart `%PDF-` validation).

---

## Stage 6: Review Workstation Frontend (`apps/web`)
- **Status**: Completed
- **Scope**:
  - React + Vite + TypeScript + Tailwind CSS v4 (`@tailwindcss/vite`) + TanStack Query v5 + `motion/react` + `gsap` + `lenis`.
  - **Queue Overview (`/`)**: 5-second attention summary metrics, segmented review progress bars, retry actions on failed versions, conditional `1500ms` polling while active.
  - **Upload View (`/upload`)**: Dynamic type selector from `/schema/fields`, drag-and-drop PDF upload, instant navigation.
  - **Split-Pane Workstation (`/documents/:id`)**: Version switcher (`v1..vN`) preserving history, inline new-version uploader, animated filter tabs, Approve/Correct controls, Gap cards, side-by-side Previous Version Diff cards, and Text (scroll-to & pulse evidence highlights) + Original PDF preview tabs.
- **Files Created**:
  - `apps/web/src/{App,main,index.css,vite-env.d.ts}`
  - `apps/web/src/lib/api.ts`
  - `apps/web/src/components/{LayoutShell,ProgressBar,SmoothScroll,StatusPill}.tsx`
  - `apps/web/src/pages/{DocumentsPage,UploadPage,DocumentDetailPage}.tsx`

---

## Stage 7: End-to-End Verification, Resilience Testing & Final Docs
- **Status**: Completed
- **Scope**:
  - Live Ollama `gemma3:4b` extraction across seeded v1 documents.
  - Live `v1 -> v2` review carry-over and diff verification.
  - In-flight `v2` upload while `v1` is extracting.
  - Redis `FLUSHALL` recovery verification and full monorepo `turbo run build typecheck test`.
  - Final [README.md](./README.md), [PLAN.md](./PLAN.md), [ARCHITECTURE.md](./ARCHITECTURE.md), and clean multi-commit Git history.
- **Observed Verification Results**:
  - **Turborepo Suite**: `18/18` tasks passed (`db:generate`, `build`, `typecheck`, `test`), `24/24` Vitest unit & integration tests passing across `@verifier/shared` (`11`), `@verifier/db` (`2`), `@verifier/api` (`7`), `@verifier/parser-worker` (`2`), `@verifier/worker-supervisor` (`2`).
  - **Live Ollama `gemma3:4b` Seeded v1 Extraction**:
    - `doc-invoice-001`: 5/5 fields extracted (`0` gaps).
    - `doc-lease-001`: 5/5 fields extracted (`tenant_name=Dana Okafor`, `monthly_rent=$2,350.00`, `security_deposit=$3,525.00`, `lease_start=March 1, 2025`, `term_months=24`, `0` gaps).
    - `doc-report-001`: 5/6 fields extracted; `median_household_income` flagged cleanly as `isGap=true` (`1` gap).
  - **Live `v1 -> v2` Carry-Over (`doc-invoice-001`)**:
    - Approved 4 fields and corrected `vendor_name` -> `"Meridian Office Supplies LLC (Verified)"` with note on `v1`, then uploaded `invoice-001.v2.pdf`.
    - `invoice_number`, `issue_date`, and `vendor_name` carried over (`reviewStatus=carried_over`, preserving v1 correction & note); `due_date` (`2025-11-13`) and `total_amount` (`$6,126.45`) reverted to `pending` with `isChangedFromPrev=true`; `v1` (`$5,230.29`) remained intact.
  - **In-Flight `v2` + Redis `FLUSHALL` Resilience**:
    - Uploaded `v2` immediately while `v1` was queued/extracting and executed `redis-cli FLUSHALL`. Outbox reconciler recovered both versions (`v1=extracted`, `v2=extracted`, `failed=0` in BullMQ).
