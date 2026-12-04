import fs from "node:fs";
import path from "node:path";
import { loadDocumentsManifest, resolveFixturePdfPath } from "@verifier/shared";
import { disconnectDb, prisma } from "./client.js";
import { ensureBucket, uploadPdfBuffer } from "./storage.js";

export async function seedV1Documents(): Promise<{ seeded: number; skipped: number }> {
  await ensureBucket();
  const manifest = loadDocumentsManifest();

  let seeded = 0;
  let skipped = 0;

  for (const entry of manifest) {
    const v1 = entry.versions.find((v) => v.version === 1);
    if (!v1) {
      continue;
    }

    const existingVersion = await prisma.documentVersion.findUnique({
      where: {
        documentId_versionNumber: {
          documentId: entry.id,
          versionNumber: 1
        }
      }
    });

    if (existingVersion) {
      skipped++;
      continue;
    }

    const pdfPath = resolveFixturePdfPath(v1.file);
    const pdfBuffer = fs.readFileSync(pdfPath);
    const fileName = path.basename(pdfPath);

    const { storageKey, sha256, sizeBytes } = await uploadPdfBuffer({
      documentId: entry.id,
      versionNumber: 1,
      buffer: pdfBuffer
    });

    await prisma.$transaction(async (tx) => {
      await tx.document.upsert({
        where: { id: entry.id },
        create: {
          id: entry.id,
          type: entry.type,
          title: entry.title,
          currentVersionNumber: 1
        },
        update: {}
      });

      await tx.documentVersion.create({
        data: {
          documentId: entry.id,
          versionNumber: 1,
          storageKey,
          fileName,
          fileSizeBytes: sizeBytes,
          fileSha256: sha256,
          parseStatus: "pending",
          status: "queued"
        }
      });
    });

    seeded++;
  }

  return { seeded, skipped };
}

const isEntrypoint =
  process.argv[1] &&
  (path.resolve(process.argv[1]).endsWith("seed.ts") ||
    path.resolve(process.argv[1]).endsWith("seed.js"));

if (isEntrypoint) {
  seedV1Documents()
    .then((result) => {
      console.log(`Seed complete: ${result.seeded} seeded, ${result.skipped} already present.`);
    })
    .catch((err) => {
      console.error("Seed failed:", err);
      process.exitCode = 1;
    })
    .finally(async () => {
      await disconnectDb();
    });
}
