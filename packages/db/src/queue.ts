import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { env } from "./env.js";

export const EXTRACTION_QUEUE_NAME = "document-extraction";

export interface ExtractionJobPayload {
  jobId: string;
  versionId: string;
  documentId: string;
  versionNumber: number;
}

export function createRedisClient(name = "verifier-redis"): Redis {
  return new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    connectionName: name,
    retryStrategy(times) {
      return Math.min(times * 200, 3000);
    }
  });
}

export function createExtractionQueue(connection?: Redis): {
  queue: Queue<ExtractionJobPayload>;
  connection: Redis;
} {
  const conn = connection ?? createRedisClient("verifier-queue");
  const queue = new Queue<ExtractionJobPayload>(EXTRACTION_QUEUE_NAME, {
    connection: conn,
    defaultJobOptions: {
      attempts: 1,
      removeOnComplete: { count: 500 },
      removeOnFail: { count: 500 }
    }
  });
  return { queue, connection: conn };
}

export async function enqueueExtractionJob(
  queue: Queue<ExtractionJobPayload>,
  payload: ExtractionJobPayload
): Promise<void> {
  await queue.add("extract-version", payload, {
    jobId: payload.jobId
  });
}

export async function checkRedisHealth(redis: Redis): Promise<boolean> {
  try {
    const res = await redis.ping();
    return res === "PONG";
  } catch {
    return false;
  }
}
