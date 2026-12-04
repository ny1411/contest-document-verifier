import { afterAll, describe, expect, it } from "vitest";
import {
  buildPdfStorageKey,
  checkMinioHealth,
  checkPostgresHealth,
  checkRedisHealth,
  createRedisClient,
  disconnectDb
} from "../index.js";

describe("@verifier/db health & storage helpers", () => {
  afterAll(async () => {
    await disconnectDb();
  });

  it("constructs deterministic versioned MinIO storage keys", () => {
    expect(buildPdfStorageKey("doc-invoice-001", 2, "abc123")).toBe(
      "documents/doc-invoice-001/v2/abc123.pdf"
    );
  });

  it("connects to Docker Postgres, Redis, and MinIO cleanly", async () => {
    const redis = createRedisClient("db-test");
    try {
      const [pgOk, redisOk, minioOk] = await Promise.all([
        checkPostgresHealth(),
        checkRedisHealth(redis),
        checkMinioHealth()
      ]);
      expect(pgOk).toBe(true);
      expect(redisOk).toBe(true);
      expect(minioOk).toBe(true);
    } finally {
      await redis.quit();
    }
  });
});
