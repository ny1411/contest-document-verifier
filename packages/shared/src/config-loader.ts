import fs from "node:fs";
import path from "node:path";
import {
  DocumentManifestEntrySchema,
  ExpectedFieldsMapSchema,
  type DocumentManifestEntry,
  type DocumentType,
  type ExpectedFieldsMap,
  type FieldDefinition
} from "./types.js";

function findFileUpward(candidates: string[], startDir = process.cwd()): string {
  let dir = path.resolve(startDir);
  for (let depth = 0; depth < 8; depth++) {
    for (const rel of candidates) {
      const target = path.resolve(dir, rel);
      if (fs.existsSync(target) && fs.statSync(target).isFile()) {
        return target;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`Could not locate any of [${candidates.join(", ")}] starting from ${startDir}`);
}

export function getWorkspaceRoot(startDir = process.cwd()): string {
  const expectedFieldsPath = process.env.EXPECTED_FIELDS_PATH
    ? path.resolve(process.env.EXPECTED_FIELDS_PATH)
    : findFileUpward(["expected-fields.json", "fixtures/expected-fields.json"], startDir);
  const dir = path.dirname(expectedFieldsPath);
  return path.basename(dir) === "fixtures" ? path.dirname(dir) : dir;
}

let cachedExpectedFields: ExpectedFieldsMap | null = null;

export function loadExpectedFields(customPath?: string): ExpectedFieldsMap {
  if (!customPath && cachedExpectedFields) {
    return cachedExpectedFields;
  }
  const filePath = customPath
    ? path.resolve(customPath)
    : process.env.EXPECTED_FIELDS_PATH
      ? path.resolve(process.env.EXPECTED_FIELDS_PATH)
      : findFileUpward(["expected-fields.json", "fixtures/expected-fields.json"]);

  const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
  const parsed = ExpectedFieldsMapSchema.parse(raw);
  if (!customPath) {
    cachedExpectedFields = parsed;
  }
  return parsed;
}

export function getFieldsForType(type: DocumentType, customPath?: string): FieldDefinition[] {
  const map = loadExpectedFields(customPath);
  return map[type];
}

export function loadDocumentsManifest(customPath?: string): DocumentManifestEntry[] {
  const filePath = customPath
    ? path.resolve(customPath)
    : process.env.DOCUMENTS_MANIFEST_PATH
      ? path.resolve(process.env.DOCUMENTS_MANIFEST_PATH)
      : findFileUpward(["documents.json", "fixtures/documents.json"]);

  const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
  if (!Array.isArray(raw)) {
    throw new Error("documents.json must be a JSON array");
  }
  return raw.map((item) => DocumentManifestEntrySchema.parse(item));
}

export function resolveFixturePdfPath(manifestFilePath: string, startDir = process.cwd()): string {
  const baseName = path.basename(manifestFilePath);
  return findFileUpward(
    [
      manifestFilePath,
      path.join("fixtures", manifestFilePath),
      baseName,
      path.join("fixtures", "documents", baseName)
    ],
    startDir
  );
}
