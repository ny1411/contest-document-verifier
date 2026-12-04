import { randomUUID } from "node:crypto";
import os from "node:os";
import { DelayedError, type Job } from "bullmq";
import type { Logger } from "pino";
import {
  prisma,
  env,
  type ExtractionJobPayload,
  type Prisma
} from "@verifier/db";
import {
  buildExtractionJsonSchema,
  buildExtractionPrompt,
  computeEvidenceHash,
  evaluateCarryOver,
  getFieldsForType,
  parseStructuredExtraction,
  verifyEvidenceVerbatim,
  type DocumentType,
  type PreviousFieldSnapshot,
  type ReviewAction,
  type VerifiedFieldResult
} from "@verifier/shared";
import { callOllamaStructured, type OllamaChatRequest, type OllamaChatResponse } from "./ollama-client.js";

export class LeaseLostError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LeaseLostError";
  }
}

export type LlmCaller = (req: OllamaChatRequest) => Promise<OllamaChatResponse>;

async function acquireOrReclaimLease(
  jobId: string,
  versionId: string,
  leaseOwner: string,
  leaseToken: string,
  ttlMs: number
): Promise<"acquired" | "already_completed" | "busy"> {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlMs);

  return prisma.$transaction(async (tx) => {
    const job = await tx.extractionJob.findUnique({
      where: { id: jobId },
      include: { lease: true, version: true }
    });

    if (!job || job.status === "completed" || job.version.status === "extracted") {
      return "already_completed";
    }
    if (job.status === "failed") {
      return "already_completed";
    }

    if (job.lease && job.lease.leaseExpiresAt > now) {
      return "busy";
    }

    await tx.extractionLease.upsert({
      where: { jobId },
      create: {
        jobId,
        leaseOwner,
        leaseToken,
        leaseExpiresAt: expiresAt,
        heartbeatAt: now
      },
      update: {
        leaseOwner,
        leaseToken,
        leaseExpiresAt: expiresAt,
        heartbeatAt: now
      }
    });

    await tx.extractionJob.update({
      where: { id: jobId },
      data: {
        status: "extracting",
        startedAt: job.startedAt ?? now,
        errorMessage: null
      }
    });

    await tx.documentVersion.update({
      where: { id: versionId },
      data: {
        status: "extracting",
        lastError: null
      }
    });

    return "acquired";
  });
}

async function renewLease(jobId: string, leaseToken: string, ttlMs: number): Promise<boolean> {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlMs);
  const res = await prisma.extractionLease.updateMany({
    where: { jobId, leaseToken },
    data: {
      leaseExpiresAt: expiresAt,
      heartbeatAt: now
    }
  });
  return res.count > 0;
}

export async function processExtractionJob(
  job: Pick<Job<ExtractionJobPayload>, "data" | "moveToDelayed" | "extendLock">,
  token: string | undefined,
  logger: Logger,
  llmCaller: LlmCaller = callOllamaStructured
): Promise<void> {
  const { jobId, versionId } = job.data;
  const workerOwner = `worker-${process.pid}-${os.hostname()}`;
  const leaseToken = randomUUID();
  const jobLog = logger.child({ jobId, versionId, documentId: job.data.documentId });

  const jobRow = await prisma.extractionJob.findUnique({
    where: { id: jobId },
    include: {
      version: {
        include: { document: true }
      }
    }
  });

  if (!jobRow || jobRow.status === "completed" || jobRow.version.status === "extracted") {
    jobLog.info("Extraction job already completed; skipping idempotently");
    return;
  }

  if (jobRow.status === "failed") {
    jobLog.info("Extraction job already marked failed; skipping");
    return;
  }

  const version = jobRow.version;
  const doc = version.document;

  if (!version.parsedText || version.parseStatus !== "parsed") {
    throw new Error(`Version ${version.id} is not parsed (parseStatus=${version.parseStatus})`);
  }

  // In-flight prior version serialization policy:
  // If v2 arrives while v1 is still queued/extracting, delay v2 cleanly without consuming retries.
  if (version.versionNumber > 1) {
    const blockingEarlierVersion = await prisma.documentVersion.findFirst({
      where: {
        documentId: version.documentId,
        versionNumber: { lt: version.versionNumber },
        status: { in: ["queued", "extracting"] }
      },
      select: { id: true, versionNumber: true, status: true }
    });

    if (blockingEarlierVersion) {
      jobLog.info(
        {
          blockingVersion: blockingEarlierVersion.versionNumber,
          blockingStatus: blockingEarlierVersion.status
        },
        "Delaying extraction until earlier document version finishes"
      );
      if (token) {
        await job.moveToDelayed(Date.now() + 2000, token);
      }
      throw new DelayedError(
        `Waiting for v${blockingEarlierVersion.versionNumber} (${blockingEarlierVersion.status})`
      );
    }
  }

  const claimStatus = await acquireOrReclaimLease(
    jobId,
    versionId,
    workerOwner,
    leaseToken,
    env.EXTRACTION_LEASE_TTL_MS
  );

  if (claimStatus === "already_completed") {
    jobLog.info("Job already completed during lease claim");
    return;
  }
  if (claimStatus === "busy") {
    jobLog.warn("Active lease held by another worker; delaying");
    if (token) {
      await job.moveToDelayed(Date.now() + 3000, token);
    }
    throw new DelayedError("Lease held by another worker");
  }

  jobLog.info({ model: jobRow.modelName, attempt: jobRow.attemptNumber }, "Acquired extraction lease");

  const heartbeatTimer = setInterval(() => {
    void (async () => {
      try {
        const renewed = await renewLease(jobId, leaseToken, env.EXTRACTION_LEASE_TTL_MS);
        if (!renewed) {
          jobLog.warn("Lease heartbeat found missing or superseded lease");
        }
        if (token) {
          await job.extendLock(token, env.EXTRACTION_LEASE_TTL_MS).catch(() => undefined);
        }
      } catch (err) {
        jobLog.warn({ err }, "Failed to renew extraction lease heartbeat");
      }
    })();
  }, env.EXTRACTION_HEARTBEAT_MS);

  try {
    const docType = doc.type as DocumentType;
    const fields = getFieldsForType(docType);
    const jsonSchema = buildExtractionJsonSchema(fields);
    const { systemPrompt, userPrompt } = buildExtractionPrompt(docType, fields, version.parsedText);
    const combinedPromptLog = `[SYSTEM]\n${systemPrompt}\n\n[USER]\n${userPrompt}`;

    await prisma.extractionJob.update({
      where: { id: jobId },
      data: { promptText: combinedPromptLog }
    });

    const llmRes = await llmCaller({
      systemPrompt,
      userPrompt,
      jsonSchema,
      model: jobRow.modelName
    });

    await prisma.extractionJob.update({
      where: { id: jobId },
      data: { rawLlmResponse: llmRes.rawContent }
    });

    const parsedOutput = parseStructuredExtraction(fields, llmRes.rawContent);

    // Deterministic verbatim evidence verification
    const verifiedFields: VerifiedFieldResult[] = fields.map((fieldDef) => {
      const candidate = parsedOutput[fieldDef.field];
      const rawVal = candidate?.value?.trim() ?? null;
      const rawEvidence = candidate?.evidence ?? null;
      const rawGapReason = candidate?.gap_reason?.trim() ?? null;

      if (!rawVal) {
        return {
          fieldName: fieldDef.field,
          fieldType: fieldDef.type,
          value: null,
          evidence: null,
          evidenceHash: null,
          evidenceStart: null,
          evidenceEnd: null,
          isGap: true,
          gapReason: rawGapReason || "Field not present in document"
        };
      }

      const verbatim = verifyEvidenceVerbatim(version.parsedText!, rawEvidence);
      if (!verbatim.valid || !verbatim.matchedText) {
        return {
          fieldName: fieldDef.field,
          fieldType: fieldDef.type,
          value: null,
          evidence: null,
          evidenceHash: null,
          evidenceStart: null,
          evidenceEnd: null,
          isGap: true,
          gapReason: "Hallucination guard: cited quote did not appear verbatim in version text"
        };
      }

      return {
        fieldName: fieldDef.field,
        fieldType: fieldDef.type,
        value: rawVal,
        evidence: verbatim.matchedText,
        evidenceHash: computeEvidenceHash(verbatim.matchedText),
        evidenceStart: verbatim.start,
        evidenceEnd: verbatim.end,
        isGap: false,
        gapReason: null
      };
    });

    // Load latest prior extracted version for carry-over comparison
    let prevParsedText: string | undefined;
    const prevFieldsByName = new Map<string, PreviousFieldSnapshot>();

    if (version.versionNumber > 1) {
      const prevVersion = await prisma.documentVersion.findFirst({
        where: {
          documentId: version.documentId,
          versionNumber: { lt: version.versionNumber },
          status: "extracted"
        },
        orderBy: { versionNumber: "desc" },
        include: {
          extractedValues: {
            include: {
              reviews: {
                orderBy: { createdAt: "desc" },
                take: 1
              }
            }
          }
        }
      });

      if (prevVersion) {
        prevParsedText = prevVersion.parsedText ?? undefined;
        for (const pv of prevVersion.extractedValues) {
          const latestRev = pv.reviews[0];
          prevFieldsByName.set(pv.fieldName, {
            id: pv.id,
            value: pv.value,
            evidence: pv.evidence,
            evidenceHash: pv.evidenceHash,
            evidenceStart: pv.evidenceStart,
            evidenceEnd: pv.evidenceEnd,
            isGap: pv.isGap,
            gapReason: pv.gapReason,
            latestReview: latestRev
              ? {
                  id: latestRev.id,
                  action: latestRev.action as ReviewAction,
                  correctedValue: latestRev.correctedValue,
                  note: latestRev.note,
                  reviewerName: latestRev.reviewerName
                }
              : null
          });
        }
      }
    }

    // Atomic fencing-checked write transaction
    await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const now = new Date();
      const lease = await tx.extractionLease.findUnique({ where: { jobId } });
      if (!lease || lease.leaseToken !== leaseToken || lease.leaseExpiresAt <= now) {
        throw new LeaseLostError(
          `Fencing check failed for job ${jobId} (lease missing, expired, or superseded)`
        );
      }

      for (const vf of verifiedFields) {
        const prev = prevFieldsByName.get(vf.fieldName);
        const decision = evaluateCarryOver({
          curr: {
            value: vf.value,
            evidence: vf.evidence,
            evidenceHash: vf.evidenceHash,
            evidenceStart: vf.evidenceStart,
            evidenceEnd: vf.evidenceEnd,
            isGap: vf.isGap,
            gapReason: vf.gapReason
          },
          currParsedText: version.parsedText!,
          prev,
          prevParsedText
        });

        const savedVal = await tx.extractedValue.upsert({
          where: {
            versionId_fieldName: {
              versionId,
              fieldName: vf.fieldName
            }
          },
          create: {
            versionId,
            fieldName: vf.fieldName,
            fieldType: vf.fieldType,
            value: vf.value,
            evidence: vf.evidence,
            evidenceHash: vf.evidenceHash,
            evidenceStart: vf.evidenceStart,
            evidenceEnd: vf.evidenceEnd,
            isGap: vf.isGap,
            gapReason: vf.gapReason,
            reviewStatus: decision.reviewStatus,
            carryOverSourceValueId: decision.carryOverSourceValueId,
            isChangedFromPrev: decision.isChangedFromPrev
          },
          update: {
            fieldType: vf.fieldType,
            value: vf.value,
            evidence: vf.evidence,
            evidenceHash: vf.evidenceHash,
            evidenceStart: vf.evidenceStart,
            evidenceEnd: vf.evidenceEnd,
            isGap: vf.isGap,
            gapReason: vf.gapReason,
            reviewStatus: decision.reviewStatus,
            carryOverSourceValueId: decision.carryOverSourceValueId,
            isChangedFromPrev: decision.isChangedFromPrev
          }
        });

        if (decision.shouldCarryOver && decision.carryOverReview) {
          const existingCarryReview = await tx.valueReview.findFirst({
            where: {
              extractedValueId: savedVal.id,
              carriedFromReviewId: decision.carryOverReview.id
            }
          });
          if (!existingCarryReview) {
            await tx.valueReview.create({
              data: {
                extractedValueId: savedVal.id,
                action: "carried_over",
                correctedValue: decision.carryOverReview.correctedValue,
                note: decision.carryOverReview.note,
                reviewerName: decision.carryOverReview.reviewerName,
                carriedFromReviewId: decision.carryOverReview.id
              }
            });
          }
        }
      }

      await tx.extractionJob.update({
        where: { id: jobId },
        data: {
          status: "completed",
          finishedAt: now,
          errorMessage: null
        }
      });

      await tx.extractionLease.deleteMany({
        where: { jobId, leaseToken }
      });

      await tx.documentVersion.update({
        where: { id: versionId },
        data: {
          status: "extracted",
          extractedAt: now,
          lastError: null
        }
      });
    });

    jobLog.info({ fieldCount: verifiedFields.length }, "Extraction completed and committed");
  } catch (err) {
    if (err instanceof DelayedError) {
      throw err;
    }
    if (err instanceof LeaseLostError) {
      jobLog.warn({ err: err.message }, "Aborted stale commit after losing lease");
      return;
    }

    const message = err instanceof Error ? err.message : String(err);
    jobLog.error({ err }, "Extraction failed");

    await prisma.$transaction(async (tx) => {
      const lease = await tx.extractionLease.findUnique({ where: { jobId } });
      if (!lease || lease.leaseToken !== leaseToken) {
        return;
      }

      const now = new Date();
      await tx.extractionJob.update({
        where: { id: jobId },
        data: {
          status: "failed",
          errorMessage: message,
          finishedAt: now
        }
      });

      await tx.extractionLease.deleteMany({
        where: { jobId, leaseToken }
      });

      await tx.documentVersion.update({
        where: { id: versionId },
        data: {
          status: "failed",
          lastError: `Extraction error: ${message}`
        }
      });
    });

    throw err;
  } finally {
    clearInterval(heartbeatTimer);
  }
}
