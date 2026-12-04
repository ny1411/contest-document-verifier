import type { Queue } from "bullmq";
import type { Logger } from "pino";
import {
  enqueueExtractionJob,
  env,
  prisma,
  type ExtractionJobPayload
} from "@verifier/db";

export interface ReconcileSummary {
  expiredLeasesRecovered: number;
  expiredLeasesFailed: number;
  missingRedisJobsEnqueued: number;
}

export async function reconcileOutboxAndLeases(
  queue: Queue<ExtractionJobPayload>,
  logger: Logger
): Promise<ReconcileSummary> {
  const summary: ReconcileSummary = {
    expiredLeasesRecovered: 0,
    expiredLeasesFailed: 0,
    missingRedisJobsEnqueued: 0
  };

  const now = new Date();

  // 1. Recover expired Postgres extraction leases (worker crash / SIGKILL / Redis FLUSHALL mid-job)
  const expiredLeases = await prisma.extractionLease.findMany({
    where: {
      leaseExpiresAt: { lt: now }
    },
    include: {
      job: {
        include: { version: true }
      }
    }
  });

  for (const lease of expiredLeases) {
    const outcome = await prisma.$transaction(async (tx) => {
      const deleted = await tx.extractionLease.deleteMany({
        where: {
          id: lease.id,
          leaseExpiresAt: { lt: new Date() }
        }
      });

      if (deleted.count === 0) {
        return "skipped" as const;
      }

      const job = lease.job;
      await tx.extractionJob.updateMany({
        where: { id: job.id, status: "extracting" },
        data: {
          status: "failed",
          errorMessage: "Lease expired — worker crashed or Redis flushed",
          finishedAt: new Date()
        }
      });

      if (job.version.status === "extracted" || job.version.parseStatus !== "parsed") {
        return "skipped" as const;
      }

      if (job.attemptNumber < env.MAX_AUTO_ATTEMPTS) {
        const activeReplacement = await tx.extractionJob.findFirst({
          where: {
            versionId: job.versionId,
            status: { in: ["queued", "extracting"] }
          }
        });

        if (!activeReplacement) {
          await tx.extractionJob.create({
            data: {
              versionId: job.versionId,
              attemptNumber: job.attemptNumber + 1,
              status: "queued",
              modelName: job.modelName
            }
          });
          await tx.documentVersion.update({
            where: { id: job.versionId },
            data: {
              status: "queued",
              lastError: null
            }
          });
          return "recovered" as const;
        }
        return "skipped" as const;
      }

      await tx.documentVersion.update({
        where: { id: job.versionId },
        data: {
          status: "failed",
          lastError: "Extraction lease expired after maximum automatic recovery attempts"
        }
      });
      return "failed" as const;
    });

    if (outcome === "recovered") {
      summary.expiredLeasesRecovered++;
      logger.warn(
        { jobId: lease.jobId, versionId: lease.job.versionId },
        "Recovered expired lease and scheduled retry job"
      );
    } else if (outcome === "failed") {
      summary.expiredLeasesFailed++;
      logger.error(
        { jobId: lease.jobId, versionId: lease.job.versionId },
        "Expired lease reached max auto-attempts; marked version failed"
      );
    }
  }

  // 2. Also detect orphaned extracting jobs that have no lease row at all (safety net)
  const orphanJobs = await prisma.extractionJob.findMany({
    where: {
      status: "extracting",
      lease: null,
      startedAt: { lt: new Date(Date.now() - env.EXTRACTION_LEASE_TTL_MS) }
    },
    include: { version: true }
  });

  for (const job of orphanJobs) {
    await prisma.$transaction(async (tx) => {
      await tx.extractionJob.update({
        where: { id: job.id },
        data: {
          status: "failed",
          errorMessage: "Orphaned extraction job without active lease",
          finishedAt: new Date()
        }
      });

      if (job.version.status !== "extracted" && job.version.parseStatus === "parsed") {
        if (job.attemptNumber < env.MAX_AUTO_ATTEMPTS) {
          await tx.extractionJob.create({
            data: {
              versionId: job.versionId,
              attemptNumber: job.attemptNumber + 1,
              status: "queued",
              modelName: job.modelName
            }
          });
          await tx.documentVersion.update({
            where: { id: job.versionId },
            data: { status: "queued", lastError: null }
          });
          summary.expiredLeasesRecovered++;
        } else {
          await tx.documentVersion.update({
            where: { id: job.versionId },
            data: {
              status: "failed",
              lastError: "Orphaned extraction job exceeded automatic recovery attempts"
            }
          });
          summary.expiredLeasesFailed++;
        }
      }
    });
  }

  // 3. Re-enqueue queued Postgres outbox jobs missing from BullMQ (e.g. after Redis FLUSHALL)
  const queuedJobs = await prisma.extractionJob.findMany({
    where: {
      status: "queued",
      version: {
        parseStatus: "parsed",
        status: { in: ["queued", "extracting"] }
      }
    },
    include: {
      version: {
        select: {
          id: true,
          documentId: true,
          versionNumber: true
        }
      }
    },
    orderBy: { createdAt: "asc" }
  });

  for (const job of queuedJobs) {
    const existingBullJob = await queue.getJob(job.id);
    if (!existingBullJob) {
      await enqueueExtractionJob(queue, {
        jobId: job.id,
        versionId: job.versionId,
        documentId: job.version.documentId,
        versionNumber: job.version.versionNumber
      });
      await prisma.extractionJob.update({
        where: { id: job.id },
        data: { enqueuedAt: new Date() }
      });
      summary.missingRedisJobsEnqueued++;
      logger.info(
        { jobId: job.id, versionId: job.versionId },
        "Re-enqueued missing queued job to BullMQ"
      );
    }
  }

  return summary;
}
