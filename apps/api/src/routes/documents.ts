import { randomUUID } from "node:crypto";
import path from "node:path";
import { Router, type Request, type Response } from "express";
import multer from "multer";
import { z } from "zod";
import {
  enqueueExtractionJob,
  env,
  getPdfObjectStream,
  prisma,
  uploadPdfBuffer,
  type ExtractionJobPayload
} from "@verifier/db";
import { DocumentTypeSchema, loadExpectedFields } from "@verifier/shared";
import type { Queue } from "bullmq";
import type { Logger } from "pino";
import {
  assertValidPdfBuffer,
  computeEffectiveValue,
  computeProgressSummary,
  sanitizeSlugId
} from "../helpers.js";

const VersionQuerySchema = z.object({
  version: z.coerce.number().int().positive().optional()
});

const ReviewBodySchema = z.object({
  action: z.enum(["approve", "correct"]),
  correctedValue: z.string().optional(),
  note: z.string().optional(),
  reviewerName: z.string().optional()
});

class HttpError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

export function createDocumentRouter(
  extractionQueue: Queue<ExtractionJobPayload>,
  logger: Logger
): Router {
  const router = Router();

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: env.MAX_UPLOAD_BYTES,
      files: 1
    }
  });

  // GET /schema/fields
  router.get("/schema/fields", (_req: Request, res: Response) => {
    res.json(loadExpectedFields());
  });

  // GET /documents
  router.get("/documents", async (_req: Request, res: Response) => {
    const docs = await prisma.document.findMany({
      orderBy: { updatedAt: "desc" },
      include: {
        versions: {
          orderBy: { versionNumber: "desc" },
          include: {
            extractedValues: {
              select: {
                reviewStatus: true,
                isGap: true
              }
            }
          }
        }
      }
    });

    res.json({
      documents: docs.map((doc) => {
        const latest = doc.versions[0] ?? null;
        return {
          id: doc.id,
          type: doc.type,
          title: doc.title,
          currentVersionNumber: doc.currentVersionNumber,
          versionCount: doc.versions.length,
          createdAt: doc.createdAt.toISOString(),
          updatedAt: doc.updatedAt.toISOString(),
          latestVersion: latest
            ? {
                id: latest.id,
                versionNumber: latest.versionNumber,
                fileName: latest.fileName,
                fileSizeBytes: latest.fileSizeBytes,
                pageCount: latest.pageCount,
                parseStatus: latest.parseStatus,
                status: latest.status,
                lastError: latest.lastError,
                createdAt: latest.createdAt.toISOString(),
                extractedAt: latest.extractedAt?.toISOString() ?? null
              }
            : null,
          progress: latest
            ? computeProgressSummary(latest.extractedValues)
            : computeProgressSummary([])
        };
      })
    });
  });

  // POST /documents (instant 201 upload: MinIO + Postgres queued; zero parsing/LLM here)
  router.post("/documents", upload.single("file"), async (req: Request, res: Response) => {
    const file = req.file;
    if (!file) {
      return res.status(400).json({ error: "Missing PDF 'file' field in multipart form" });
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawType = typeof body.type === "string" ? body.type.trim() : "";
    const typeResult = DocumentTypeSchema.safeParse(rawType);
    if (!typeResult.success) {
      return res.status(400).json({
        error: "Invalid or missing 'type' field. Expected one of: invoice, lease, market_report"
      });
    }

    const originalName = file.originalname || "document.pdf";
    try {
      assertValidPdfBuffer(file.buffer, originalName);
    } catch (err) {
      return res.status(400).json({ error: (err as Error).message });
    }

    const requestedId =
      typeof body.id === "string" && body.id.trim().length > 0
        ? sanitizeSlugId(body.id)
        : "";
    const docId = requestedId || `doc-${typeResult.data}-${randomUUID().slice(0, 8)}`;

    const existingDoc = await prisma.document.findUnique({ where: { id: docId } });
    if (existingDoc) {
      return res.status(409).json({ error: `Document with id "${docId}" already exists` });
    }

    const baseTitle = path.basename(originalName, path.extname(originalName));
    const requestedTitle = typeof body.title === "string" ? body.title.trim() : "";
    const title = requestedTitle || baseTitle || docId;

    const { storageKey, sha256, sizeBytes } = await uploadPdfBuffer({
      documentId: docId,
      versionNumber: 1,
      buffer: file.buffer
    });

    const created = await prisma.$transaction(async (tx) => {
      const doc = await tx.document.create({
        data: {
          id: docId,
          type: typeResult.data,
          title,
          currentVersionNumber: 1
        }
      });

      const version = await tx.documentVersion.create({
        data: {
          documentId: doc.id,
          versionNumber: 1,
          storageKey,
          fileName: originalName,
          fileSizeBytes: sizeBytes,
          fileSha256: sha256,
          parseStatus: "pending",
          status: "queued"
        }
      });

      return { doc, version };
    });

    return res.status(201).json({
      id: created.doc.id,
      type: created.doc.type,
      title: created.doc.title,
      currentVersionNumber: created.doc.currentVersionNumber,
      version: {
        id: created.version.id,
        versionNumber: created.version.versionNumber,
        fileName: created.version.fileName,
        fileSizeBytes: created.version.fileSizeBytes,
        parseStatus: created.version.parseStatus,
        status: created.version.status,
        createdAt: created.version.createdAt.toISOString()
      }
    });
  });

  // POST /documents/:id/versions (instant 201 upload; preserves prior versions & lets in-flight v1 finish)
  router.post(
    "/documents/:id/versions",
    upload.single("file"),
    async (req: Request, res: Response) => {
      const id = String(req.params.id ?? "").trim();
      if (!id) {
        return res.status(400).json({ error: "Document id is required" });
      }

      const doc = await prisma.document.findUnique({ where: { id } });
      if (!doc) {
        return res.status(404).json({ error: `Document "${id}" not found` });
      }

      const file = req.file;
      if (!file) {
        return res.status(400).json({ error: "Missing PDF 'file' field in multipart form" });
      }

      const originalName = file.originalname || "document.pdf";
      try {
        assertValidPdfBuffer(file.buffer, originalName);
      } catch (err) {
        return res.status(400).json({ error: (err as Error).message });
      }

      const createdVersion = await prisma.$transaction(async (tx) => {
        const updatedDoc = await tx.document.update({
          where: { id },
          data: {
            currentVersionNumber: { increment: 1 }
          }
        });

        const versionNumber = updatedDoc.currentVersionNumber;
        const { storageKey, sha256, sizeBytes } = await uploadPdfBuffer({
          documentId: id,
          versionNumber,
          buffer: file.buffer
        });

        return tx.documentVersion.create({
          data: {
            documentId: id,
            versionNumber,
            storageKey,
            fileName: originalName,
            fileSizeBytes: sizeBytes,
            fileSha256: sha256,
            parseStatus: "pending",
            status: "queued"
          }
        });
      });

      return res.status(201).json({
        documentId: id,
        currentVersionNumber: createdVersion.versionNumber,
        version: {
          id: createdVersion.id,
          versionNumber: createdVersion.versionNumber,
          fileName: createdVersion.fileName,
          fileSizeBytes: createdVersion.fileSizeBytes,
          parseStatus: createdVersion.parseStatus,
          status: createdVersion.status,
          createdAt: createdVersion.createdAt.toISOString()
        }
      });
    }
  );

  // GET /documents/:id
  router.get("/documents/:id", async (req: Request, res: Response) => {
    const id = String(req.params.id ?? "").trim();
    if (!id) {
      throw new HttpError(400, "Document id is required");
    }

    const queryResult = VersionQuerySchema.safeParse(req.query);
    if (!queryResult.success) {
      return res.status(400).json({ error: "Invalid 'version' query parameter" });
    }

    const doc = await prisma.document.findUnique({
      where: { id },
      include: {
        versions: {
          orderBy: { versionNumber: "desc" },
          select: {
            id: true,
            versionNumber: true,
            fileName: true,
            fileSizeBytes: true,
            pageCount: true,
            parseStatus: true,
            status: true,
            lastError: true,
            createdAt: true,
            extractedAt: true
          }
        }
      }
    });

    if (!doc) {
      return res.status(404).json({ error: `Document "${id}" not found` });
    }

    const targetVersionNumber = queryResult.data.version ?? doc.currentVersionNumber;
    const activeVersion = await prisma.documentVersion.findUnique({
      where: {
        documentId_versionNumber: {
          documentId: id,
          versionNumber: targetVersionNumber
        }
      },
      include: {
        extractionJobs: {
          orderBy: { attemptNumber: "desc" },
          take: 5,
          select: {
            id: true,
            attemptNumber: true,
            status: true,
            modelName: true,
            errorMessage: true,
            startedAt: true,
            finishedAt: true,
            createdAt: true
          }
        },
        extractedValues: {
          orderBy: { createdAt: "asc" },
          include: {
            reviews: {
              orderBy: { createdAt: "desc" }
            },
            carryOverSourceValue: {
              include: {
                version: { select: { versionNumber: true } },
                reviews: {
                  orderBy: { createdAt: "desc" },
                  take: 1
                }
              }
            }
          }
        }
      }
    });

    if (!activeVersion) {
      return res.status(404).json({
        error: `Version ${targetVersionNumber} not found for document "${id}"`
      });
    }

    const expectedDefs = loadExpectedFields()[doc.type];
    const orderIndex = new Map(expectedDefs.map((d, idx) => [d.field, idx]));
    const sortedValues = [...activeVersion.extractedValues].sort((a, b) => {
      return (orderIndex.get(a.fieldName) ?? 999) - (orderIndex.get(b.fieldName) ?? 999);
    });

    const progress = computeProgressSummary(sortedValues);

    return res.json({
      id: doc.id,
      type: doc.type,
      title: doc.title,
      currentVersionNumber: doc.currentVersionNumber,
      createdAt: doc.createdAt.toISOString(),
      updatedAt: doc.updatedAt.toISOString(),
      versions: doc.versions.map((v) => ({
        ...v,
        createdAt: v.createdAt.toISOString(),
        extractedAt: v.extractedAt?.toISOString() ?? null
      })),
      activeVersion: {
        id: activeVersion.id,
        versionNumber: activeVersion.versionNumber,
        fileName: activeVersion.fileName,
        fileSizeBytes: activeVersion.fileSizeBytes,
        pageCount: activeVersion.pageCount,
        parseStatus: activeVersion.parseStatus,
        status: activeVersion.status,
        lastError: activeVersion.lastError,
        parsedText: activeVersion.parsedText,
        createdAt: activeVersion.createdAt.toISOString(),
        extractedAt: activeVersion.extractedAt?.toISOString() ?? null,
        progress,
        jobs: activeVersion.extractionJobs.map((j) => ({
          ...j,
          startedAt: j.startedAt?.toISOString() ?? null,
          finishedAt: j.finishedAt?.toISOString() ?? null,
          createdAt: j.createdAt.toISOString()
        })),
        values: sortedValues.map((val) => {
          const latestReview = val.reviews[0] ?? null;
          const prevSource = val.carryOverSourceValue;
          const prevLatestReview = prevSource?.reviews[0] ?? null;

          return {
            id: val.id,
            fieldName: val.fieldName,
            fieldType: val.fieldType,
            value: val.value,
            effectiveValue: computeEffectiveValue(val, latestReview),
            evidence: val.evidence,
            evidenceHash: val.evidenceHash,
            evidenceStart: val.evidenceStart,
            evidenceEnd: val.evidenceEnd,
            isGap: val.isGap,
            gapReason: val.gapReason,
            reviewStatus: val.reviewStatus,
            isChangedFromPrev: val.isChangedFromPrev,
            latestReview: latestReview
              ? {
                  id: latestReview.id,
                  action: latestReview.action,
                  correctedValue: latestReview.correctedValue,
                  note: latestReview.note,
                  reviewerName: latestReview.reviewerName,
                  carriedFromReviewId: latestReview.carriedFromReviewId,
                  createdAt: latestReview.createdAt.toISOString()
                }
              : null,
            reviewHistory: val.reviews.map((r) => ({
              id: r.id,
              action: r.action,
              correctedValue: r.correctedValue,
              note: r.note,
              reviewerName: r.reviewerName,
              carriedFromReviewId: r.carriedFromReviewId,
              createdAt: r.createdAt.toISOString()
            })),
            previousValue: prevSource
              ? {
                  id: prevSource.id,
                  versionNumber: prevSource.version.versionNumber,
                  value: prevSource.value,
                  effectiveValue: computeEffectiveValue(prevSource, prevLatestReview),
                  evidence: prevSource.evidence,
                  isGap: prevSource.isGap,
                  gapReason: prevSource.gapReason,
                  reviewStatus: prevSource.reviewStatus,
                  latestReview: prevLatestReview
                    ? {
                        id: prevLatestReview.id,
                        action: prevLatestReview.action,
                        correctedValue: prevLatestReview.correctedValue,
                        note: prevLatestReview.note,
                        reviewerName: prevLatestReview.reviewerName,
                        createdAt: prevLatestReview.createdAt.toISOString()
                      }
                    : null
                }
              : null
          };
        })
      }
    });
  });

  // GET /documents/:id/versions/:version/pdf
  router.get("/documents/:id/versions/:version/pdf", async (req: Request, res: Response) => {
    const id = String(req.params.id ?? "").trim();
    const versionParsed = z.coerce.number().int().positive().safeParse(req.params.version);
    if (!id || !versionParsed.success) {
      return res.status(400).json({ error: "Invalid document id or version number" });
    }
    const version = versionParsed.data;

    const ver = await prisma.documentVersion.findUnique({
      where: {
        documentId_versionNumber: {
          documentId: id,
          versionNumber: version
        }
      }
    });

    if (!ver) {
      return res.status(404).json({ error: `Version ${version} not found for document "${id}"` });
    }

    const { stream, contentLength } = await getPdfObjectStream(ver.storageKey);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="${path.basename(ver.fileName)}"`);
    if (contentLength !== undefined) {
      res.setHeader("Content-Length", String(contentLength));
    }

    stream.on("error", (err) => {
      logger.error({ err, documentId: id, version }, "Error streaming PDF from MinIO");
      if (!res.headersSent) {
        res.status(500).json({ error: "Failed to stream PDF" });
      } else {
        res.destroy();
      }
    });
    res.on("close", () => {
      stream.destroy();
    });

    stream.pipe(res);
  });

  // POST /documents/:id/versions/:version/retry
  router.post(
    "/documents/:id/versions/:version/retry",
    async (req: Request, res: Response) => {
      const id = String(req.params.id ?? "").trim();
      const versionParsed = z.coerce.number().int().positive().safeParse(req.params.version);
      if (!id || !versionParsed.success) {
        return res.status(400).json({ error: "Invalid document id or version number" });
      }
      const version = versionParsed.data;

      const ver = await prisma.documentVersion.findUnique({
        where: {
          documentId_versionNumber: {
            documentId: id,
            versionNumber: version
          }
        }
      });

      if (!ver) {
        return res.status(404).json({ error: `Version ${version} not found for document "${id}"` });
      }

      if (ver.status !== "failed") {
        return res.status(409).json({
          error: `Version ${version} has status "${ver.status}"; only failed versions can be retried`
        });
      }

      if (ver.parseStatus === "failed") {
        await prisma.documentVersion.update({
          where: { id: ver.id },
          data: {
            parseStatus: "pending",
            status: "queued",
            lastError: null,
            parseLeaseOwner: null,
            parseLeaseToken: null,
            parseLeaseExpiresAt: null
          }
        });

        return res.json({
          status: "queued",
          mode: "reparse",
          versionNumber: version
        });
      }

      const newJob = await prisma.$transaction(async (tx) => {
        const maxAttempt = await tx.extractionJob.aggregate({
          where: { versionId: ver.id },
          _max: { attemptNumber: true }
        });
        const attemptNumber = (maxAttempt._max.attemptNumber ?? 0) + 1;

        await tx.documentVersion.update({
          where: { id: ver.id },
          data: {
            status: "queued",
            lastError: null
          }
        });

        return tx.extractionJob.create({
          data: {
            versionId: ver.id,
            attemptNumber,
            status: "queued",
            modelName: env.OLLAMA_MODEL
          }
        });
      });

      try {
        await enqueueExtractionJob(extractionQueue, {
          jobId: newJob.id,
          versionId: ver.id,
          documentId: id,
          versionNumber: version
        });
        await prisma.extractionJob.update({
          where: { id: newJob.id },
          data: { enqueuedAt: new Date() }
        });
      } catch (err) {
        logger.warn({ err, jobId: newJob.id }, "Retry enqueue failed; reconciler will recover");
      }

      return res.json({
        status: "queued",
        mode: "reextract",
        jobId: newJob.id,
        attemptNumber: newJob.attemptNumber,
        versionNumber: version
      });
    }
  );

  // POST /values/:id/review
  router.post("/values/:id/review", async (req: Request, res: Response) => {
    const id = String(req.params.id ?? "").trim();
    if (!id) {
      return res.status(400).json({ error: "Extracted value id is required" });
    }

    const parsed = ReviewBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: parsed.error.issues[0]?.message ?? "Invalid review payload"
      });
    }

    const { action, correctedValue, note, reviewerName } = parsed.data;
    if (action === "correct" && (!correctedValue || correctedValue.trim().length === 0)) {
      return res.status(400).json({
        error: "correctedValue is required when action is 'correct'"
      });
    }

    const existing = await prisma.extractedValue.findUnique({
      where: { id },
      include: { version: true }
    });

    if (!existing) {
      return res.status(404).json({ error: `Extracted value "${id}" not found` });
    }

    const mappedAction = action === "approve" ? "approved" : "corrected";
    const normalizedCorrection = action === "correct" ? correctedValue!.trim() : null;
    const normalizedNote = note?.trim() ? note.trim() : null;
    const reviewer = reviewerName?.trim() || "reviewer";

    const result = await prisma.$transaction(async (tx) => {
      const review = await tx.valueReview.create({
        data: {
          extractedValueId: id,
          action: mappedAction,
          correctedValue: normalizedCorrection,
          note: normalizedNote,
          reviewerName: reviewer
        }
      });

      const updatedValue = await tx.extractedValue.update({
        where: { id },
        data: {
          reviewStatus: mappedAction
        }
      });

      const allValues = await tx.extractedValue.findMany({
        where: { versionId: existing.versionId },
        select: { reviewStatus: true, isGap: true }
      });

      return {
        review,
        updatedValue,
        progress: computeProgressSummary(allValues)
      };
    });

    return res.json({
      id: result.updatedValue.id,
      fieldName: result.updatedValue.fieldName,
      value: result.updatedValue.value,
      effectiveValue: computeEffectiveValue(result.updatedValue, result.review),
      reviewStatus: result.updatedValue.reviewStatus,
      review: {
        id: result.review.id,
        action: result.review.action,
        correctedValue: result.review.correctedValue,
        note: result.review.note,
        reviewerName: result.review.reviewerName,
        createdAt: result.review.createdAt.toISOString()
      },
      progress: result.progress
    });
  });

  // GET /documents/:id/progress
  router.get("/documents/:id/progress", async (req: Request, res: Response) => {
    const id = String(req.params.id ?? "").trim();
    if (!id) {
      return res.status(400).json({ error: "Document id is required" });
    }

    const queryResult = VersionQuerySchema.safeParse(req.query);
    if (!queryResult.success) {
      return res.status(400).json({ error: "Invalid 'version' query parameter" });
    }

    const doc = await prisma.document.findUnique({ where: { id } });
    if (!doc) {
      return res.status(404).json({ error: `Document "${id}" not found` });
    }

    const versionNumber = queryResult.data.version ?? doc.currentVersionNumber;
    const ver = await prisma.documentVersion.findUnique({
      where: {
        documentId_versionNumber: {
          documentId: id,
          versionNumber
        }
      },
      include: {
        extractedValues: {
          select: { reviewStatus: true, isGap: true }
        }
      }
    });

    if (!ver) {
      return res.status(404).json({
        error: `Version ${versionNumber} not found for document "${id}"`
      });
    }

    return res.json({
      documentId: id,
      versionNumber: ver.versionNumber,
      status: ver.status,
      parseStatus: ver.parseStatus,
      ...computeProgressSummary(ver.extractedValues)
    });
  });

  return router;
}
