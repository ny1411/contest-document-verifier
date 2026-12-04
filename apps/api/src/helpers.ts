import type { ExtractedValue, ValueReview } from "@verifier/db";

export interface ProgressSummary {
  total: number;
  pending: number;
  approved: number;
  corrected: number;
  carriedOver: number;
  gaps: number;
  reviewed: number;
}

export function computeProgressSummary(
  values: Array<Pick<ExtractedValue, "reviewStatus" | "isGap">>
): ProgressSummary {
  let pending = 0;
  let approved = 0;
  let corrected = 0;
  let carriedOver = 0;
  let gaps = 0;

  for (const val of values) {
    if (val.isGap) gaps++;
    switch (val.reviewStatus) {
      case "pending":
        pending++;
        break;
      case "approved":
        approved++;
        break;
      case "corrected":
        corrected++;
        break;
      case "carried_over":
        carriedOver++;
        break;
    }
  }

  return {
    total: values.length,
    pending,
    approved,
    corrected,
    carriedOver,
    gaps,
    reviewed: approved + corrected + carriedOver
  };
}

export function computeEffectiveValue(
  extractedValue: Pick<ExtractedValue, "value">,
  latestReview: Pick<ValueReview, "correctedValue"> | null | undefined
): string | null {
  if (latestReview?.correctedValue !== null && latestReview?.correctedValue !== undefined) {
    return latestReview.correctedValue;
  }
  return extractedValue.value;
}

export function assertValidPdfBuffer(buffer: Buffer, fileName: string): void {
  if (!buffer || buffer.byteLength === 0) {
    throw new Error(`Uploaded file "${fileName}" is empty`);
  }
  if (buffer.subarray(0, 5).toString("ascii") !== "%PDF-") {
    throw new Error(`Uploaded file "${fileName}" is not a valid PDF (missing %PDF- signature)`);
  }
}

export function sanitizeSlugId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}
