import { describe, expect, it } from "vitest";
import {
  buildExtractionJsonSchema,
  buildExtractionPrompt,
  computeEvidenceHash,
  evaluateCarryOver,
  getFieldsForType,
  loadDocumentsManifest,
  loadExpectedFields,
  normalizeEvidence,
  resolveFixturePdfPath,
  verifyEvidenceVerbatim
} from "../index.js";

describe("config-loader", () => {
  it("loads expected-fields.json for all three document types", () => {
    const fields = loadExpectedFields();
    expect(fields.invoice.map((f) => f.field)).toEqual([
      "invoice_number",
      "issue_date",
      "due_date",
      "vendor_name",
      "total_amount"
    ]);
    expect(fields.lease).toHaveLength(5);
    expect(fields.market_report).toHaveLength(6);
    expect(getFieldsForType("market_report")[5]?.field).toBe("median_household_income");
  });

  it("loads documents.json and resolves all 4 fixture PDFs", () => {
    const manifest = loadDocumentsManifest();
    expect(manifest).toHaveLength(3);
    for (const doc of manifest) {
      for (const ver of doc.versions) {
        const resolved = resolveFixturePdfPath(ver.file);
        expect(resolved.endsWith(".pdf")).toBe(true);
      }
    }
  });
});

describe("extraction-schema", () => {
  it("builds valid JSON Schema and extraction prompt for Ollama", () => {
    const fields = getFieldsForType("invoice");
    const jsonSchema = buildExtractionJsonSchema(fields);
    expect(jsonSchema.type).toBe("object");
    expect(jsonSchema.properties).toBeDefined();
    expect((jsonSchema.required as string[]).length).toBe(fields.length);

    const { systemPrompt, userPrompt } = buildExtractionPrompt(
      "invoice",
      fields,
      "Invoice #: INV-1001"
    );
    expect(systemPrompt).toContain("VERBATIM");
    expect(userPrompt).toContain("INV-1001");
  });
});

describe("verifyEvidenceVerbatim", () => {
  const sampleText = [
    "MERIDIAN OFFICE SUPPLIES",
    "Invoice #: INV-2026-001",
    "Issue Date: 2026-01-15",
    "Due Date:   2026-02-15",
    "Total   Due:\n    $4,120.00"
  ].join("\n");

  it("matches exact verbatim substring and computes offsets", () => {
    const res = verifyEvidenceVerbatim(sampleText, "Invoice #: INV-2026-001");
    expect(res.valid).toBe(true);
    expect(res.start).not.toBeNull();
    expect(res.end).not.toBeNull();
    expect(sampleText.slice(res.start!, res.end!)).toBe("Invoice #: INV-2026-001");
  });

  it("matches whitespace-wrapped / column-padded quotes without relaxing non-whitespace characters", () => {
    const res = verifyEvidenceVerbatim(sampleText, "Total Due: $4,120.00");
    expect(res.valid).toBe(true);
    expect(res.matchedText).toBe("Total   Due:\n    $4,120.00");
    expect(sampleText.slice(res.start!, res.end!)).toBe("Total   Due:\n    $4,120.00");
  });

  it("rejects hallucinated quotes that do not appear verbatim in parsed text", () => {
    const res = verifyEvidenceVerbatim(sampleText, "Total Due: $4,120.50");
    expect(res.valid).toBe(false);
    expect(res.start).toBeNull();
    expect(res.end).toBeNull();
  });

  it("rejects empty or null evidence", () => {
    expect(verifyEvidenceVerbatim(sampleText, null).valid).toBe(false);
    expect(verifyEvidenceVerbatim(sampleText, "   ").valid).toBe(false);
  });
});

describe("evaluateCarryOver", () => {
  const v1Text = [
    "MERIDIAN OFFICE SUPPLIES",
    "Invoice #: INV-001",
    "Issue Date: Jan 10, 2026",
    "Due Date: Feb 10, 2026",
    "Total Due: $1,200.00"
  ].join("\n");

  const v2Text = [
    "MERIDIAN OFFICE SUPPLIES",
    "Notice: Updated payment terms added on top.",
    "Additional line shifting offsets.",
    "Invoice #: INV-001",
    "Issue Date: Jan 10, 2026",
    "Due Date: Feb 25, 2026",
    "Total Due: $1,350.00"
  ].join("\n");

  it("carries over previously approved/corrected review when evidence is unchanged despite shifted line offsets", () => {
    const v1Evidence = "Invoice #: INV-001";
    const v2Match = verifyEvidenceVerbatim(v2Text, v1Evidence);
    const decision = evaluateCarryOver({
      curr: {
        value: "INV-001",
        evidence: v2Match.matchedText,
        evidenceHash: computeEvidenceHash(v2Match.matchedText),
        evidenceStart: v2Match.start,
        evidenceEnd: v2Match.end,
        isGap: false,
        gapReason: null
      },
      currParsedText: v2Text,
      prev: {
        id: "val-v1-inv",
        value: "INV-001",
        evidence: v1Evidence,
        evidenceHash: computeEvidenceHash(v1Evidence),
        evidenceStart: 25,
        evidenceEnd: 43,
        isGap: false,
        gapReason: null,
        latestReview: {
          id: "rev-1",
          action: "approved",
          correctedValue: null,
          note: "Verified against ERP",
          reviewerName: "reviewer"
        }
      },
      prevParsedText: v1Text
    });

    expect(decision.unchanged).toBe(true);
    expect(decision.shouldCarryOver).toBe(true);
    expect(decision.reviewStatus).toBe("carried_over");
    expect(decision.isChangedFromPrev).toBe(false);
    expect(decision.carryOverReview?.id).toBe("rev-1");
  });

  it("handles quote-boundary jitter when surrounding source line is identical", () => {
    const v1Match = verifyEvidenceVerbatim(v1Text, "MERIDIAN OFFICE SUPPLIES");
    const v2Match = verifyEvidenceVerbatim(v2Text, "MERIDIAN OFFICE");
    const decision = evaluateCarryOver({
      curr: {
        value: "Meridian Office Supplies",
        evidence: v2Match.matchedText,
        evidenceHash: computeEvidenceHash(v2Match.matchedText),
        evidenceStart: v2Match.start,
        evidenceEnd: v2Match.end,
        isGap: false,
        gapReason: null
      },
      currParsedText: v2Text,
      prev: {
        id: "val-v1-vendor",
        value: "Meridian Office Supplies",
        evidence: v1Match.matchedText,
        evidenceHash: computeEvidenceHash(v1Match.matchedText),
        evidenceStart: v1Match.start,
        evidenceEnd: v1Match.end,
        isGap: false,
        gapReason: null,
        latestReview: {
          id: "rev-2",
          action: "corrected",
          correctedValue: "Meridian Office Supplies Inc.",
          note: "Canonical legal name",
          reviewerName: "alice"
        }
      },
      prevParsedText: v1Text
    });

    expect(decision.unchanged).toBe(true);
    expect(decision.reviewStatus).toBe("carried_over");
    expect(decision.carryOverReview?.correctedValue).toBe("Meridian Office Supplies Inc.");
  });

  it("resets changed field to pending and marks isChangedFromPrev=true", () => {
    const v1Match = verifyEvidenceVerbatim(v1Text, "Total Due: $1,200.00");
    const v2Match = verifyEvidenceVerbatim(v2Text, "Total Due: $1,350.00");
    const decision = evaluateCarryOver({
      curr: {
        value: "$1,350.00",
        evidence: v2Match.matchedText,
        evidenceHash: computeEvidenceHash(v2Match.matchedText),
        evidenceStart: v2Match.start,
        evidenceEnd: v2Match.end,
        isGap: false,
        gapReason: null
      },
      currParsedText: v2Text,
      prev: {
        id: "val-v1-total",
        value: "$1,200.00",
        evidence: v1Match.matchedText,
        evidenceHash: computeEvidenceHash(v1Match.matchedText),
        evidenceStart: v1Match.start,
        evidenceEnd: v1Match.end,
        isGap: false,
        gapReason: null,
        latestReview: {
          id: "rev-3",
          action: "approved",
          correctedValue: null,
          note: null,
          reviewerName: "reviewer"
        }
      },
      prevParsedText: v1Text
    });

    expect(decision.unchanged).toBe(false);
    expect(decision.shouldCarryOver).toBe(false);
    expect(decision.reviewStatus).toBe("pending");
    expect(decision.isChangedFromPrev).toBe(true);
    expect(decision.carryOverSourceValueId).toBe("val-v1-total");
  });

  it("normalizes typographic dashes and smart quotes consistently", () => {
    expect(normalizeEvidence("“Eastport — Q3”")).toBe('"Eastport - Q3"');
  });
});
