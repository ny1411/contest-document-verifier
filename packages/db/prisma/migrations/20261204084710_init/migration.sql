-- CreateEnum
CREATE TYPE "DocumentType" AS ENUM ('invoice', 'lease', 'market_report');

-- CreateEnum
CREATE TYPE "ParseStatus" AS ENUM ('pending', 'parsing', 'parsed', 'failed');

-- CreateEnum
CREATE TYPE "VersionStatus" AS ENUM ('queued', 'extracting', 'extracted', 'failed');

-- CreateEnum
CREATE TYPE "JobStatus" AS ENUM ('queued', 'extracting', 'completed', 'failed');

-- CreateEnum
CREATE TYPE "ReviewStatus" AS ENUM ('pending', 'approved', 'corrected', 'carried_over');

-- CreateEnum
CREATE TYPE "ReviewAction" AS ENUM ('approved', 'corrected', 'carried_over');

-- CreateTable
CREATE TABLE "documents" (
    "id" TEXT NOT NULL,
    "type" "DocumentType" NOT NULL,
    "title" TEXT NOT NULL,
    "current_version_number" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "document_versions" (
    "id" TEXT NOT NULL,
    "document_id" TEXT NOT NULL,
    "version_number" INTEGER NOT NULL,
    "storage_key" TEXT NOT NULL,
    "file_name" TEXT NOT NULL,
    "file_size_bytes" INTEGER NOT NULL,
    "file_sha256" TEXT NOT NULL,
    "parsed_text" TEXT,
    "page_count" INTEGER,
    "parse_status" "ParseStatus" NOT NULL DEFAULT 'pending',
    "parse_lease_owner" TEXT,
    "parse_lease_token" TEXT,
    "parse_lease_expires_at" TIMESTAMP(3),
    "status" "VersionStatus" NOT NULL DEFAULT 'queued',
    "last_error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "extracted_at" TIMESTAMP(3),

    CONSTRAINT "document_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "extraction_jobs" (
    "id" TEXT NOT NULL,
    "version_id" TEXT NOT NULL,
    "attempt_number" INTEGER NOT NULL,
    "status" "JobStatus" NOT NULL DEFAULT 'queued',
    "enqueued_at" TIMESTAMP(3),
    "model_name" TEXT NOT NULL,
    "prompt_text" TEXT,
    "raw_llm_response" TEXT,
    "error_message" TEXT,
    "started_at" TIMESTAMP(3),
    "finished_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "extraction_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "extraction_leases" (
    "id" TEXT NOT NULL,
    "job_id" TEXT NOT NULL,
    "lease_owner" TEXT NOT NULL,
    "lease_token" TEXT NOT NULL,
    "lease_expires_at" TIMESTAMP(3) NOT NULL,
    "heartbeat_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "extraction_leases_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "extracted_values" (
    "id" TEXT NOT NULL,
    "version_id" TEXT NOT NULL,
    "field_name" TEXT NOT NULL,
    "field_type" TEXT NOT NULL,
    "value" TEXT,
    "evidence" TEXT,
    "evidence_hash" TEXT,
    "evidence_start" INTEGER,
    "evidence_end" INTEGER,
    "is_gap" BOOLEAN NOT NULL DEFAULT false,
    "gap_reason" TEXT,
    "review_status" "ReviewStatus" NOT NULL DEFAULT 'pending',
    "carry_over_source_value_id" TEXT,
    "is_changed_from_prev" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "extracted_values_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "value_reviews" (
    "id" TEXT NOT NULL,
    "extracted_value_id" TEXT NOT NULL,
    "action" "ReviewAction" NOT NULL,
    "corrected_value" TEXT,
    "note" TEXT,
    "reviewer_name" TEXT NOT NULL DEFAULT 'reviewer',
    "carried_from_review_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "value_reviews_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "document_versions_parse_status_parse_lease_expires_at_idx" ON "document_versions"("parse_status", "parse_lease_expires_at");

-- CreateIndex
CREATE INDEX "document_versions_document_id_status_idx" ON "document_versions"("document_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "document_versions_document_id_version_number_key" ON "document_versions"("document_id", "version_number");

-- CreateIndex
CREATE INDEX "extraction_jobs_status_created_at_idx" ON "extraction_jobs"("status", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "extraction_jobs_version_id_attempt_number_key" ON "extraction_jobs"("version_id", "attempt_number");

-- CreateIndex
CREATE UNIQUE INDEX "extraction_leases_job_id_key" ON "extraction_leases"("job_id");

-- CreateIndex
CREATE INDEX "extraction_leases_lease_expires_at_idx" ON "extraction_leases"("lease_expires_at");

-- CreateIndex
CREATE INDEX "extracted_values_version_id_review_status_idx" ON "extracted_values"("version_id", "review_status");

-- CreateIndex
CREATE UNIQUE INDEX "extracted_values_version_id_field_name_key" ON "extracted_values"("version_id", "field_name");

-- CreateIndex
CREATE INDEX "value_reviews_extracted_value_id_created_at_idx" ON "value_reviews"("extracted_value_id", "created_at");

-- AddForeignKey
ALTER TABLE "document_versions" ADD CONSTRAINT "document_versions_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "extraction_jobs" ADD CONSTRAINT "extraction_jobs_version_id_fkey" FOREIGN KEY ("version_id") REFERENCES "document_versions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "extraction_leases" ADD CONSTRAINT "extraction_leases_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "extraction_jobs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "extracted_values" ADD CONSTRAINT "extracted_values_version_id_fkey" FOREIGN KEY ("version_id") REFERENCES "document_versions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "extracted_values" ADD CONSTRAINT "extracted_values_carry_over_source_value_id_fkey" FOREIGN KEY ("carry_over_source_value_id") REFERENCES "extracted_values"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "value_reviews" ADD CONSTRAINT "value_reviews_extracted_value_id_fkey" FOREIGN KEY ("extracted_value_id") REFERENCES "extracted_values"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "value_reviews" ADD CONSTRAINT "value_reviews_carried_from_review_id_fkey" FOREIGN KEY ("carried_from_review_id") REFERENCES "value_reviews"("id") ON DELETE SET NULL ON UPDATE CASCADE;
