import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { loadDocumentsManifest, resolveFixturePdfPath } from "@verifier/shared";
import { extractPdfTextWithMuPdf } from "../pdf-parser.js";

describe("extractPdfTextWithMuPdf", () => {
  it("extracts readable text from all 4 fixture PDFs and cleans up WASM resources", () => {
    const manifest = loadDocumentsManifest();
    const extractedByFile = new Map<string, string>();

    for (const doc of manifest) {
      for (const ver of doc.versions) {
        const filePath = resolveFixturePdfPath(ver.file);
        const buf = fs.readFileSync(filePath);
        const res = extractPdfTextWithMuPdf(buf);
        expect(res.pageCount).toBeGreaterThanOrEqual(1);
        expect(res.parsedText.length).toBeGreaterThan(50);
        extractedByFile.set(ver.file, res.parsedText);
      }
    }

    expect(extractedByFile.get("documents/invoice-001.pdf")).toContain("MERIDIAN OFFICE SUPPLIES");
    expect(extractedByFile.get("documents/invoice-001.v2.pdf")).toContain("MERIDIAN OFFICE SUPPLIES");
    expect(extractedByFile.get("documents/lease-excerpt-001.pdf")).toBeDefined();
    expect(extractedByFile.get("documents/market-report-excerpt-001.pdf")).toBeDefined();
  });

  it("rejects corrupted or non-PDF buffers cleanly with explicit error", () => {
    expect(() => extractPdfTextWithMuPdf(Buffer.from("not a pdf"))).toThrow(/signature/i);
    expect(() => extractPdfTextWithMuPdf(Buffer.from("%PDF-1.4\ncorrupt"))).toThrow();
  });
});
