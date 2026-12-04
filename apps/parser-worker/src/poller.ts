import { randomUUID } from "node:crypto";
import os from "node:os";
import type { Queue } from "bullmq";
import type { Logger } from "pino";
import {
  downloadPdfBuffer,
  enqueueExtractionJob,
  env,
  pool,
  prisma,
  type ExtractionJobPayload
} from "@verifier/db";
import { extractPdfTextWithMuPdf } from "./pdf-parser.js";

interface ClaimedParseVersion {
  id: string;
  documentId: string;
  versionNumber: number;
  storageKey: string;
  fileName: string;
}

export async function claimNextParseVersion(
  leaseOwner: string,
  leaseToken: string,
  leaseTtlMs: number
): Promise<ClaimedParseVersion | null> {
  const result = await pool.query<ClaimedParseVersion>(
    `
    WITH candidate AS (
      SELECT id
      FROM document_versions
      WHERE parse_status = 'pending'
         OR (parse_status = 'parsing' AND parse_lease_expires_at < NOW())
      ORDER BY created_at ASC
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    UPDATE document_versions dv
    SET parse_status = 'parsing',
        parse_lease_owner = $1,
        parse_lease_token = $2,
        parse_lease_expires_at = NOW() + ($3::int * INTERVAL '1 millisecond')
    FROM candidate
    WHERE dv.id = candidate.id
    RETURNING
      dv.id,
      dv.document_id AS "documentId",
      dv.version_number AS "versionNumber",
      dv.storage_key AS "storageKey",
      dv.file_name AS "fileName"
    `,
    [leaseOwner, leaseToken, leaseTtlMs]
  );

  return result.rows[0] ?? null;
}

export async function processNextParseJob(
  queue: Queue<ExtractionJobPayload>,
  logger: Logger
): Promise<boolean> {
  const leaseOwner = `parser-${process.pid}-${os.hostname()}`;
  const leaseToken = randomUUID();

  const claimed = await claimNextParseVersion(leaseOwner, leaseToken, env.PARSER_LEASE_TTL_MS);
  if (!claimed) {
    return false;
  }

  const jobLog = logger.child({
    versionId: claimed.id,
    documentId: claimed.documentId,
    versionNumber: claimed.versionNumber,
    fileName: claimed.fileName
  });

  jobLog.info("Claimed PDF version for parsing");

  try {
    const pdfBuffer = await downloadPdfBuffer(claimed.storageKey);
    const { parsedText, pageCount } = extractPdfTextWithMuPdf(pdfBuffer);

    const createdJob = await prisma.$transaction(async (tx) => {
      const updated = await tx.documentVersion.updateMany({
        where: {
          id: claimed.id,
          parseLeaseToken: leaseToken
        },
        data: {
          parsedText,
          pageCount,
          parseStatus: "parsed",
          parseLeaseOwner: null,
          parseLeaseToken: null,
          parseLeaseExpiresAt: null,
          lastError: null
        }
      });

      if (updated.count === 0) {
        throw new Error("Parse lease lost before saving parsed text");
      }

      const maxAttempt = await tx.extractionJob.aggregate({
        where: { versionId: claimed.id },
        _max: { attemptNumber: true }
      });
      const attemptNumber = (maxAttempt._max.attemptNumber ?? 0) + 1;

      return tx.extractionJob.create({
        data: {
          versionId: claimed.id,
          attemptNumber,
          status: "queued",
          modelName: env.OLLAMA_MODEL
        }
      });
    });

    try {
      await enqueueExtractionJob(queue, {
        jobId: createdJob.id,
        versionId: claimed.id,
        documentId: claimed.documentId,
        versionNumber: claimed.versionNumber
      });
      await prisma.extractionJob.update({
        where: { id: createdJob.id },
        data: { enqueuedAt: new Date() }
      });
      jobLog.info(
        { jobId: createdJob.id, pageCount, textLength: parsedText.length },
        "Parsed PDF and enqueued extraction job"
      );
    } catch (enqueueErr) {
      jobLog.warn(
        { err: enqueueErr, jobId: createdJob.id },
        "Parsed PDF and persisted extraction_jobs row, but Redis enqueue failed (reconciler will recover)"
      );
    }
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    jobLog.error({ err }, "PDF parsing failed");

    await prisma.documentVersion.updateMany({
      where: {
        id: claimed.id,
        parseLeaseToken: leaseToken
      },
      data: {
        parseStatus: "failed",
        status: "failed",
        lastError: `PDF parse error: ${errorMessage}`,
        parseLeaseOwner: null,
        parseLeaseToken: null,
        parseLeaseExpiresAt: null
      }
    });
  }

  return true;
}
