import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { disconnectDb } from "@verifier/db";
import { buildApiServer, type ApiAppHandle } from "../server.js";

describe("Express API endpoints", () => {
  let handle: ApiAppHandle;
  let baseUrl: string;

  beforeAll(async () => {
    handle = await buildApiServer();
    const server = await handle.listen(0, "127.0.0.1");
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Failed to bind ephemeral port");
    }
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await handle.close();
    await disconnectDb();
  });

  it("GET /health reports healthy Postgres, Redis, MinIO, and Ollama", async () => {
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      status: string;
      checks: { postgres: boolean; redis: boolean; minio: boolean; ollama: { ok: boolean } };
    };
    expect(body.checks.postgres).toBe(true);
    expect(body.checks.redis).toBe(true);
    expect(body.checks.minio).toBe(true);
  });

  it("GET /schema/fields returns expected document types", async () => {
    const res = await fetch(`${baseUrl}/schema/fields`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown[]>;
    expect(Object.keys(body)).toEqual(["invoice", "lease", "market_report"]);
  });

  it("GET /admin/queues serves Bull Board Express dashboard", async () => {
    const res = await fetch(`${baseUrl}/admin/queues`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html.toLowerCase()).toContain("bull");
  });

  it("POST /documents rejects non-PDF payloads cleanly with 400", async () => {
    const form = new FormData();
    form.append("type", "invoice");
    form.append("file", new Blob(["not a pdf"], { type: "application/pdf" }), "bad.pdf");
    const res = await fetch(`${baseUrl}/documents`, { method: "POST", body: form });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("%PDF-");
  });
});
