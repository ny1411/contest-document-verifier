import pino from "pino";
import { createExtractionQueue, disconnectDb, env } from "@verifier/db";
import { processNextParseJob } from "./poller.js";

const logger = pino({
  name: "parser-worker",
  level: env.LOG_LEVEL
});

async function main(): Promise<void> {
  const { queue, connection } = createExtractionQueue();
  let shuttingDown = false;
  let activeSleepTimer: NodeJS.Timeout | null = null;

  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "Shutting down parser worker");
    if (activeSleepTimer) {
      clearTimeout(activeSleepTimer);
    }
    await queue.close().catch(() => undefined);
    await connection.quit().catch(() => undefined);
    await disconnectDb().catch(() => undefined);
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  logger.info(
    { pollIntervalMs: env.PARSER_POLL_INTERVAL_MS, leaseTtlMs: env.PARSER_LEASE_TTL_MS },
    "Parser worker started (Postgres SKIP LOCKED polling, no Redis parse queue)"
  );

  while (!shuttingDown) {
    try {
      const processed = await processNextParseJob(queue, logger);
      if (processed) {
        continue;
      }
    } catch (err) {
      logger.error({ err }, "Unexpected parser poll cycle error");
    }

    await new Promise<void>((resolve) => {
      activeSleepTimer = setTimeout(() => {
        activeSleepTimer = null;
        resolve();
      }, env.PARSER_POLL_INTERVAL_MS);
    });
  }
}

void main();
