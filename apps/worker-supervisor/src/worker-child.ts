import { Worker } from "bullmq";
import pino from "pino";
import {
  EXTRACTION_QUEUE_NAME,
  createExtractionQueue,
  createRedisClient,
  disconnectDb,
  env,
  type ExtractionJobPayload
} from "@verifier/db";
import { processExtractionJob } from "./processor.js";

const logger = pino({
  name: `llm-worker-${process.pid}`,
  level: env.LOG_LEVEL
});

async function main(): Promise<void> {
  const workerConnection = createRedisClient(`llm-worker-${process.pid}`);
  const { queue, connection: queueConnection } = createExtractionQueue();

  let activeJobs = 0;
  let lastActivityAt = Date.now();
  let shuttingDown = false;

  const worker = new Worker<ExtractionJobPayload>(
    EXTRACTION_QUEUE_NAME,
    async (job, token) => {
      activeJobs++;
      lastActivityAt = Date.now();
      try {
        await processExtractionJob(job, token, logger);
      } finally {
        activeJobs--;
        lastActivityAt = Date.now();
      }
    },
    {
      connection: workerConnection,
      concurrency: 1,
      lockDuration: env.EXTRACTION_LEASE_TTL_MS,
      lockRenewTime: env.EXTRACTION_HEARTBEAT_MS
    }
  );

  worker.on("failed", (job, err) => {
    logger.warn({ jobId: job?.id, err: err.message }, "BullMQ job failed");
  });

  const shutdown = async (reason: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ reason }, "Ephemeral LLM worker exiting");
    clearInterval(idleTimer);
    await worker.close().catch(() => undefined);
    await queue.close().catch(() => undefined);
    await workerConnection.quit().catch(() => undefined);
    await queueConnection.quit().catch(() => undefined);
    await disconnectDb().catch(() => undefined);
    process.exit(0);
  };

  const idleTimer = setInterval(() => {
    void (async () => {
      if (shuttingDown || activeJobs > 0) return;
      if (Date.now() - lastActivityAt < env.WORKER_IDLE_TIMEOUT_MS) return;

      try {
        const waiting = await queue.getWaitingCount();
        const active = await queue.getActiveCount();
        if (waiting === 0 && active === 0 && activeJobs === 0) {
          await shutdown("idle_timeout");
        }
      } catch {
        // Ignore transient Redis poll errors during idle check
      }
    })();
  }, 2000);

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  logger.info(
    { idleTimeoutMs: env.WORKER_IDLE_TIMEOUT_MS, model: env.OLLAMA_MODEL },
    "Ephemeral LLM worker ready"
  );
}

void main();
