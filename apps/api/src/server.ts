import http from "node:http";
import { createBullBoard } from "@bull-board/api";
import { BullMQAdapter } from "@bull-board/api/bullMQAdapter";
import { ExpressAdapter } from "@bull-board/express";
import cors from "cors";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import multer from "multer";
import pino, { type Logger } from "pino";
import {
  checkMinioHealth,
  checkPostgresHealth,
  checkRedisHealth,
  createExtractionQueue,
  createRedisClient,
  env,
  type ExtractionJobPayload
} from "@verifier/db";
import type { Queue } from "bullmq";
import type { Redis } from "ioredis";
import { createDocumentRouter } from "./routes/documents.js";

async function checkOllamaReady(): Promise<{ ok: boolean; modelLoaded: boolean }> {
  try {
    const endpoint = `${env.OLLAMA_BASE_URL.replace(/\/+$/, "")}/api/tags`;
    const res = await fetch(endpoint, { signal: AbortSignal.timeout(2500) });
    if (!res.ok) return { ok: false, modelLoaded: false };
    const data = (await res.json()) as { models?: Array<{ name?: string; model?: string }> };
    const modelLoaded = Boolean(
      data.models?.some((m) => m.name === env.OLLAMA_MODEL || m.model === env.OLLAMA_MODEL)
    );
    return { ok: true, modelLoaded };
  } catch {
    return { ok: false, modelLoaded: false };
  }
}

export interface ApiAppHandle {
  app: Express;
  logger: Logger;
  queue: Queue<ExtractionJobPayload>;
  redis: Redis;
  listen: (port?: number, host?: string) => Promise<http.Server>;
  close: () => Promise<void>;
}

export async function buildApiServer(): Promise<ApiAppHandle> {
  const logger = pino({
    name: "api",
    level: env.LOG_LEVEL
  });

  const app = express();
  app.disable("x-powered-by");

  const allowedOrigins =
    env.CORS_ORIGIN === "*"
      ? true
      : env.CORS_ORIGIN.split(",").map((s) => s.trim());

  app.use(
    cors({
      origin: allowedOrigins,
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]
    })
  );

  app.use(express.json({ limit: "2mb" }));

  // Structured HTTP request logging
  app.use((req: Request, res: Response, next: NextFunction) => {
    const startedAt = Date.now();
    res.on("finish", () => {
      if (req.path.startsWith("/admin/queues")) return;
      logger.info(
        {
          method: req.method,
          url: req.originalUrl,
          statusCode: res.statusCode,
          durationMs: Date.now() - startedAt
        },
        "HTTP request"
      );
    });
    next();
  });

  const redis = createRedisClient("api-health-and-queue");
  const { queue } = createExtractionQueue(redis);

  // Bull Board queue inspector at /admin/queues
  const serverAdapter = new ExpressAdapter();
  serverAdapter.setBasePath("/admin/queues");
  createBullBoard({
    queues: [new BullMQAdapter(queue)],
    serverAdapter
  });
  app.use("/admin/queues", serverAdapter.getRouter());

  app.get("/health", async (_req: Request, res: Response) => {
    const [postgres, redisOk, minio, ollama] = await Promise.all([
      checkPostgresHealth(),
      checkRedisHealth(redis),
      checkMinioHealth(),
      checkOllamaReady()
    ]);

    const coreHealthy = postgres && redisOk && minio;
    const statusCode = coreHealthy ? 200 : 503;

    res.status(statusCode).json({
      status: coreHealthy && ollama.ok ? "ok" : coreHealthy ? "degraded_llm" : "unhealthy",
      checks: {
        postgres,
        redis: redisOk,
        minio,
        ollama: {
          ...ollama,
          model: env.OLLAMA_MODEL
        }
      },
      timestamp: new Date().toISOString()
    });
  });

  app.use("/", createDocumentRouter(queue, logger));

  // Express 5 centralized error handler (including Multer upload limit errors)
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof multer.MulterError) {
      const code = err.code === "LIMIT_FILE_SIZE" ? 413 : 400;
      return res.status(code).json({ error: err.message });
    }

    const statusCode =
      typeof (err as { statusCode?: number }).statusCode === "number"
        ? (err as { statusCode: number }).statusCode
        : 500;
    if (statusCode >= 500) {
      logger.error({ err, method: req.method, url: req.originalUrl }, "Unhandled server error");
    }
    const message = err instanceof Error ? err.message : "Internal server error";
    return res.status(statusCode).json({ error: message });
  });

  let httpServer: http.Server | null = null;

  const listen = (port = env.API_PORT, host = env.API_HOST) =>
    new Promise<http.Server>((resolve, reject) => {
      const server = app.listen(port, host, () => {
        httpServer = server;
        logger.info({ host, port }, "Express API server listening");
        resolve(server);
      });
      server.on("error", reject);
    });

  const close = async () => {
    if (httpServer) {
      await new Promise<void>((resolve) => {
        httpServer!.close(() => resolve());
      });
      httpServer = null;
    }
    await queue.close().catch(() => undefined);
    await redis.quit().catch(() => undefined);
  };

  return { app, logger, queue, redis, listen, close };
}
