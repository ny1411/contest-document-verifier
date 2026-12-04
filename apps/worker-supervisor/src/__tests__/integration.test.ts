import { randomUUID } from "node:crypto";
import fs from "node:fs";
import pino from "pino";
import { afterAll, describe, expect, it } from "vitest";
import { createExtractionQueue, disconnectDb, prisma } from "@verifier/db";
import { resolveFixturePdfPath } from "@verifier/shared";
import { extractPdfTextWithMuPdf } from "../../../parser-worker/src/pdf-parser.js";
import { processExtractionJob, type LlmCaller } from "../processor.js";
import { reconcileOutboxAndLeases } from "../reconciler.js";

const logger = pino({ level: "silent" });

describe("worker-supervisor Postgres integration", () => {
  const createdDocIds: string[] = [];

  afterAll(async () => {
    for (const id of createdDocIds) {
      await prisma.document.deleteMany({ where: { id } });
    }
    await disconnectDb();
  });

  it("enforces hallucination guard, idempotency, and v1->v2 review carry-over", async () => {
    const docId = `test-inv-${randomUUID().slice(0, 8)}`;
    createdDocIds.push(docId);

    const v1Text = extractPdfTextWithMuPdf(
      fs.readFileSync(resolveFixturePdfPath("documents/invoice-001.pdf"))
    ).parsedText;
    const v2Text = extractPdfTextWithMuPdf(
      fs.readFileSync(resolveFixturePdfPath("documents/invoice-001.v2.pdf"))
    ).parsedText;

    const doc = await prisma.document.create({
      data: {
        id: docId,
        type: "invoice",
        title: "Test Invoice Carry-Over",
        currentVersionNumber: 1
      }
    });

    const v1 = await prisma.documentVersion.create({
      data: {
        documentId: doc.id,
        versionNumber: 1,
        storageKey: `test/${docId}/v1.pdf`,
        fileName: "invoice-001.pdf",
        fileSizeBytes: 100,
        fileSha256: "abc",
        parsedText: v1Text,
        pageCount: 1,
        parseStatus: "parsed",
        status: "queued"
      }
    });

    const job1 = await prisma.extractionJob.create({
      data: {
        versionId: v1.id,
        attemptNumber: 1,
        status: "queued",
        modelName: "gemma3:4b"
      }
    });

    const fakeJobHandle = (jobId: string, versionId: string, versionNumber: number) => ({
      data: { jobId, versionId, documentId: doc.id, versionNumber },
      moveToDelayed: async () => undefined,
      extendLock: async () => undefined
    });

    // Pick actual lines from v1Text so verbatim check succeeds for real fields and fails for fabricated one
    const lines1 = v1Text.split("\n").map((l) => l.trim()).filter(Boolean);
    const findLine = (lines: string[], needle: string) =>
      lines.find((l) => l.toLowerCase().includes(needle.toLowerCase())) ?? lines[0]!;

    const mockV1Llm: LlmCaller = async () => ({
      model: "gemma3:4b",
      rawContent: JSON.stringify({
        invoice_number: { value: "INV-2025-0847", evidence: findLine(lines1, "INV-2025-0847"), gap_reason: null },
        issue_date: { value: "2025-09-14", evidence: findLine(lines1, "Issue Date:"), gap_reason: null },
        due_date: { value: "2025-10-14", evidence: findLine(lines1, "Due Date:"), gap_reason: null },
        vendor_name: { value: "MERIDIAN OFFICE SUPPLIES LLC", evidence: findLine(lines1, "MERIDIAN"), gap_reason: null },
        total_amount: {
          value: "$99,999.99",
          evidence: "Fabricated quote not in document",
          gap_reason: null
        }
      })
    });

    await processExtractionJob(fakeJobHandle(job1.id, v1.id, 1), undefined, logger, mockV1Llm);

    // Verify hallucinated total_amount was converted to a gap
    const v1Values = await prisma.extractedValue.findMany({ where: { versionId: v1.id } });
    expect(v1Values).toHaveLength(5);
    const v1Total = v1Values.find((v) => v.fieldName === "total_amount")!;
    expect(v1Total.isGap).toBe(true);
    expect(v1Total.value).toBeNull();
    expect(v1Total.gapReason).toContain("Hallucination guard");

    // Idempotency: re-running a second job for the same v1 must not duplicate rows
    await prisma.documentVersion.update({ where: { id: v1.id }, data: { status: "queued" } });
    const job1b = await prisma.extractionJob.create({
      data: { versionId: v1.id, attemptNumber: 2, status: "queued", modelName: "gemma3:4b" }
    });
    const mockV1Valid: LlmCaller = async () => ({
      model: "gemma3:4b",
      rawContent: JSON.stringify({
        invoice_number: { value: "INV-2025-0847", evidence: findLine(lines1, "INV-2025-0847"), gap_reason: null },
        issue_date: { value: "2025-09-14", evidence: findLine(lines1, "Issue Date:"), gap_reason: null },
        due_date: { value: "2025-10-14", evidence: findLine(lines1, "Due Date:"), gap_reason: null },
        vendor_name: { value: "MERIDIAN OFFICE SUPPLIES LLC", evidence: findLine(lines1, "MERIDIAN"), gap_reason: null },
        total_amount: { value: "$5,230.29", evidence: findLine(lines1, "Total Due:"), gap_reason: null }
      })
    });
    await processExtractionJob(fakeJobHandle(job1b.id, v1.id, 1), undefined, logger, mockV1Valid);
    const v1ValuesAfterSecondRun = await prisma.extractedValue.findMany({
      where: { versionId: v1.id }
    });
    expect(v1ValuesAfterSecondRun).toHaveLength(5);

    // Simulate human reviews on v1
    for (const val of v1ValuesAfterSecondRun) {
      if (val.fieldName === "vendor_name") {
        await prisma.valueReview.create({
          data: {
            extractedValueId: val.id,
            action: "corrected",
            correctedValue: "Meridian Office Supplies LLC",
            note: "Legal suffix added"
          }
        });
        await prisma.extractedValue.update({ where: { id: val.id }, data: { reviewStatus: "corrected" } });
      } else {
        await prisma.valueReview.create({
          data: { extractedValueId: val.id, action: "approved" }
        });
        await prisma.extractedValue.update({ where: { id: val.id }, data: { reviewStatus: "approved" } });
      }
    }

    // Now create v2 where due_date and total_amount changed in invoice-001.v2.pdf
    const v2 = await prisma.documentVersion.create({
      data: {
        documentId: doc.id,
        versionNumber: 2,
        storageKey: `test/${docId}/v2.pdf`,
        fileName: "invoice-001.v2.pdf",
        fileSizeBytes: 120,
        fileSha256: "def",
        parsedText: v2Text,
        pageCount: 1,
        parseStatus: "parsed",
        status: "queued"
      }
    });
    const job2 = await prisma.extractionJob.create({
      data: { versionId: v2.id, attemptNumber: 1, status: "queued", modelName: "gemma3:4b" }
    });

    const lines2 = v2Text.split("\n").map((l) => l.trim()).filter(Boolean);
    const mockV2Llm: LlmCaller = async () => ({
      model: "gemma3:4b",
      rawContent: JSON.stringify({
        invoice_number: { value: "INV-2025-0847", evidence: findLine(lines2, "INV-2025-0847"), gap_reason: null },
        issue_date: { value: "2025-09-14", evidence: findLine(lines2, "Issue Date:"), gap_reason: null },
        due_date: { value: "2025-11-13", evidence: findLine(lines2, "Due Date:"), gap_reason: null },
        vendor_name: { value: "MERIDIAN OFFICE SUPPLIES LLC", evidence: findLine(lines2, "MERIDIAN"), gap_reason: null },
        total_amount: { value: "$6,126.45", evidence: findLine(lines2, "Total Due:"), gap_reason: null }
      })
    });

    await processExtractionJob(fakeJobHandle(job2.id, v2.id, 2), undefined, logger, mockV2Llm);

    const v2Values = await prisma.extractedValue.findMany({
      where: { versionId: v2.id },
      include: { reviews: true }
    });
    expect(v2Values).toHaveLength(5);

    const v2Vendor = v2Values.find((v) => v.fieldName === "vendor_name")!;
    expect(v2Vendor.reviewStatus).toBe("carried_over");
    expect(v2Vendor.reviews[0]?.correctedValue).toBe("Meridian Office Supplies LLC");
    expect(v2Vendor.reviews[0]?.note).toBe("Legal suffix added");

    const v2InvoiceNum = v2Values.find((v) => v.fieldName === "invoice_number")!;
    expect(v2InvoiceNum.reviewStatus).toBe("carried_over");

    const v2Due = v2Values.find((v) => v.fieldName === "due_date")!;
    expect(v2Due.reviewStatus).toBe("pending");
    expect(v2Due.isChangedFromPrev).toBe(true);

    const v2Total = v2Values.find((v) => v.fieldName === "total_amount")!;
    expect(v2Total.reviewStatus).toBe("pending");
    expect(v2Total.isChangedFromPrev).toBe(true);
  });

  it("recovers expired leases and missing BullMQ jobs in reconciler (Redis FLUSHALL resilience)", async () => {
    const docId = `test-rec-${randomUUID().slice(0, 8)}`;
    createdDocIds.push(docId);

    const doc = await prisma.document.create({
      data: { id: docId, type: "lease", title: "Recovery Test", currentVersionNumber: 1 }
    });
    const ver = await prisma.documentVersion.create({
      data: {
        documentId: doc.id,
        versionNumber: 1,
        storageKey: `test/${docId}/v1.pdf`,
        fileName: "lease.pdf",
        fileSizeBytes: 50,
        fileSha256: "zzz",
        parsedText: "Lease text",
        pageCount: 1,
        parseStatus: "parsed",
        status: "extracting"
      }
    });
    const job = await prisma.extractionJob.create({
      data: {
        versionId: ver.id,
        attemptNumber: 1,
        status: "extracting",
        modelName: "gemma3:4b",
        startedAt: new Date(Date.now() - 120_000)
      }
    });
    await prisma.extractionLease.create({
      data: {
        jobId: job.id,
        leaseOwner: "dead-worker",
        leaseToken: "dead-token",
        leaseExpiresAt: new Date(Date.now() - 10_000),
        heartbeatAt: new Date(Date.now() - 30_000)
      }
    });

    const { queue, connection } = createExtractionQueue();
    try {
      const summary = await reconcileOutboxAndLeases(queue, logger);
      expect(summary.expiredLeasesRecovered).toBeGreaterThanOrEqual(1);
      expect(summary.missingRedisJobsEnqueued).toBeGreaterThanOrEqual(1);

      const attempt2 = await prisma.extractionJob.findUnique({
        where: { versionId_attemptNumber: { versionId: ver.id, attemptNumber: 2 } }
      });
      expect(attempt2).not.toBeNull();
      expect(attempt2?.status).toBe("queued");

      const bullJob = await queue.getJob(attempt2!.id);
      expect(bullJob).not.toBeNull();
      await bullJob?.remove();
    } finally {
      await queue.close();
      await connection.quit();
    }
  });
});
