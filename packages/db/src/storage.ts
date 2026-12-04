import { createHash } from "node:crypto";
import type { Readable } from "node:stream";
import {
  CreateBucketCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client
} from "@aws-sdk/client-s3";
import { env } from "./env.js";

const globalForS3 = globalThis as unknown as {
  s3Client?: S3Client;
  bucketEnsured?: Promise<void>;
};

export const s3Client =
  globalForS3.s3Client ??
  new S3Client({
    endpoint: env.MINIO_ENDPOINT,
    region: env.MINIO_REGION,
    forcePathStyle: true,
    credentials: {
      accessKeyId: env.MINIO_ACCESS_KEY,
      secretAccessKey: env.MINIO_SECRET_KEY
    }
  });

if (env.NODE_ENV !== "production") {
  globalForS3.s3Client = s3Client;
}

export async function ensureBucket(): Promise<void> {
  if (!globalForS3.bucketEnsured) {
    globalForS3.bucketEnsured = (async () => {
      try {
        await s3Client.send(new HeadBucketCommand({ Bucket: env.MINIO_BUCKET }));
      } catch {
        try {
          await s3Client.send(new CreateBucketCommand({ Bucket: env.MINIO_BUCKET }));
        } catch (err) {
          // Ignore BucketAlreadyOwnedByYou / BucketAlreadyExists races
          const code = (err as { name?: string })?.name ?? "";
          if (code !== "BucketAlreadyOwnedByYou" && code !== "BucketAlreadyExists") {
            globalForS3.bucketEnsured = undefined;
            throw err;
          }
        }
      }
    })();
  }
  return globalForS3.bucketEnsured;
}

export function computeBufferSha256(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

export function buildPdfStorageKey(
  documentId: string,
  versionNumber: number,
  sha256: string
): string {
  return `documents/${documentId}/v${versionNumber}/${sha256}.pdf`;
}

export async function uploadPdfBuffer(params: {
  documentId: string;
  versionNumber: number;
  buffer: Buffer;
}): Promise<{ storageKey: string; sha256: string; sizeBytes: number }> {
  await ensureBucket();
  const sha256 = computeBufferSha256(params.buffer);
  const storageKey = buildPdfStorageKey(params.documentId, params.versionNumber, sha256);

  await s3Client.send(
    new PutObjectCommand({
      Bucket: env.MINIO_BUCKET,
      Key: storageKey,
      Body: params.buffer,
      ContentType: "application/pdf",
      ContentLength: params.buffer.byteLength
    })
  );

  return {
    storageKey,
    sha256,
    sizeBytes: params.buffer.byteLength
  };
}

export async function downloadPdfBuffer(storageKey: string): Promise<Buffer> {
  const response = await s3Client.send(
    new GetObjectCommand({
      Bucket: env.MINIO_BUCKET,
      Key: storageKey
    })
  );

  if (!response.Body) {
    throw new Error(`Empty response body for MinIO key: ${storageKey}`);
  }

  const byteArray = await response.Body.transformToByteArray();
  return Buffer.from(byteArray);
}

export async function getPdfObjectStream(storageKey: string): Promise<{
  stream: Readable;
  contentLength: number | undefined;
}> {
  const response = await s3Client.send(
    new GetObjectCommand({
      Bucket: env.MINIO_BUCKET,
      Key: storageKey
    })
  );

  if (!response.Body) {
    throw new Error(`Empty stream for MinIO key: ${storageKey}`);
  }

  return {
    stream: response.Body as Readable,
    contentLength: response.ContentLength
  };
}

export async function checkMinioHealth(): Promise<boolean> {
  try {
    await ensureBucket();
    await s3Client.send(new HeadBucketCommand({ Bucket: env.MINIO_BUCKET }));
    return true;
  } catch {
    return false;
  }
}
