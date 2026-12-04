import fs from "node:fs";
import path from "node:path";
import { config as loadDotenv } from "dotenv";

let loaded = false;

export function loadMonorepoEnv(): void {
  if (loaded) return;
  loaded = true;
  let dir = process.cwd();
  for (let i = 0; i < 8; i++) {
    const candidate = path.resolve(dir, ".env");
    if (fs.existsSync(candidate)) {
      loadDotenv({ path: candidate, override: false });
      return;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
}

loadMonorepoEnv();

function readInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export const env = {
  NODE_ENV: process.env.NODE_ENV ?? "development",
  LOG_LEVEL: process.env.LOG_LEVEL ?? "info",
  DATABASE_URL:
    process.env.DATABASE_URL ??
    "postgresql://verifier:verifier_dev@localhost:5433/document_verifier?schema=public",
  REDIS_URL: process.env.REDIS_URL ?? "redis://localhost:6379",
  MINIO_ENDPOINT: process.env.MINIO_ENDPOINT ?? "http://localhost:9000",
  MINIO_REGION: process.env.MINIO_REGION ?? "us-east-1",
  MINIO_ACCESS_KEY: process.env.MINIO_ACCESS_KEY ?? "verifier_minio",
  MINIO_SECRET_KEY: process.env.MINIO_SECRET_KEY ?? "verifier_minio_secret",
  MINIO_BUCKET: process.env.MINIO_BUCKET ?? "documents",
  OLLAMA_BASE_URL: (process.env.OLLAMA_BASE_URL ?? "http://127.0.0.1:11434").replace(
    "://localhost:",
    "://127.0.0.1:"
  ),
  OLLAMA_MODEL: process.env.OLLAMA_MODEL ?? "gemma3:4b",
  OLLAMA_TIMEOUT_MS: readInt("OLLAMA_TIMEOUT_MS", 120000),
  API_HOST: process.env.API_HOST ?? "0.0.0.0",
  API_PORT: readInt("API_PORT", 3001),
  CORS_ORIGIN: process.env.CORS_ORIGIN ?? "http://localhost:5173",
  MAX_UPLOAD_BYTES: readInt("MAX_UPLOAD_BYTES", 25 * 1024 * 1024),
  PARSER_POLL_INTERVAL_MS: readInt("PARSER_POLL_INTERVAL_MS", 1000),
  PARSER_LEASE_TTL_MS: readInt("PARSER_LEASE_TTL_MS", 60000),
  MAX_LLM_WORKERS: readInt("MAX_LLM_WORKERS", 1),
  WORKER_IDLE_TIMEOUT_MS: readInt("WORKER_IDLE_TIMEOUT_MS", 15000),
  EXTRACTION_LEASE_TTL_MS: readInt("EXTRACTION_LEASE_TTL_MS", 90000),
  EXTRACTION_HEARTBEAT_MS: readInt("EXTRACTION_HEARTBEAT_MS", 20000),
  RECONCILER_INTERVAL_MS: readInt("RECONCILER_INTERVAL_MS", 5000),
  MAX_AUTO_ATTEMPTS: readInt("MAX_AUTO_ATTEMPTS", 2)
};
