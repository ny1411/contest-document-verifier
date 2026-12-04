import { fork, type ChildProcess } from "node:child_process";
import path from "node:path";
import pino from "pino";
import { createExtractionQueue, disconnectDb, env } from "@verifier/db";
import { reconcileOutboxAndLeases } from "./reconciler.js";

const logger = pino({
  name: "worker-supervisor",
  level: env.LOG_LEVEL
});

async function main(): Promise<void> {
  const { queue, connection } = createExtractionQueue();
  const activeChildren = new Set<ChildProcess>();
  let shuttingDown = false;
  let reconciling = false;

  const isTsSource = import.meta.filename.endsWith(".ts");
  const childScript = path.resolve(
    import.meta.dirname,
    isTsSource ? "worker-child.ts" : "worker-child.js"
  );

  const spawnWorker = () => {
    if (shuttingDown) return;
    const child = fork(childScript, [], {
      stdio: "inherit",
      execArgv: isTsSource ? ["--import", "tsx"] : []
    });
    activeChildren.add(child);
    logger.info(
      { childPid: child.pid, activeWorkers: activeChildren.size, maxWorkers: env.MAX_LLM_WORKERS },
      "Spawned ephemeral LLM worker"
    );

    child.on("exit", (code, signal) => {
      activeChildren.delete(child);
      logger.info(
        { childPid: child.pid, code, signal, activeWorkers: activeChildren.size },
        "Ephemeral LLM worker exited"
      );
    });
  };

  const runReconcile = async () => {
    if (shuttingDown || reconciling) return;
    reconciling = true;
    try {
      const summary = await reconcileOutboxAndLeases(queue, logger);
      if (
        summary.expiredLeasesRecovered > 0 ||
        summary.expiredLeasesFailed > 0 ||
        summary.missingRedisJobsEnqueued > 0
      ) {
        logger.info(summary, "Reconciler processed recovery actions");
      }
    } catch (err) {
      logger.error({ err }, "Reconciler sweep failed");
    } finally {
      reconciling = false;
    }
  };

  const checkScale = async () => {
    if (shuttingDown) return;
    try {
      const counts = await queue.getJobCounts("waiting", "active", "delayed");
      const waitingCount = counts.waiting ?? 0;
      const activeCount = counts.active ?? 0;
      const needed = Math.min(env.MAX_LLM_WORKERS, waitingCount + activeCount);
      while (activeChildren.size < needed) {
        spawnWorker();
      }
    } catch (err) {
      logger.warn({ err }, "Failed to inspect queue depth");
    }
  };

  await runReconcile();
  await checkScale();

  const reconcileTimer = setInterval(() => void runReconcile(), env.RECONCILER_INTERVAL_MS);
  const scaleTimer = setInterval(() => void checkScale(), 1000);

  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "Shutting down worker supervisor");
    clearInterval(reconcileTimer);
    clearInterval(scaleTimer);

    for (const child of activeChildren) {
      child.kill("SIGTERM");
    }

    await queue.close().catch(() => undefined);
    await connection.quit().catch(() => undefined);
    await disconnectDb().catch(() => undefined);
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  logger.info(
    {
      maxWorkers: env.MAX_LLM_WORKERS,
      reconcilerIntervalMs: env.RECONCILER_INTERVAL_MS,
      idleTimeoutMs: env.WORKER_IDLE_TIMEOUT_MS
    },
    "Worker supervisor started (0 pre-warmed idle LLM workers)"
  );
}

void main();
