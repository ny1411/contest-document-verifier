import { createHash } from "node:crypto";
import type { ReviewAction, ReviewStatus } from "./types.js";

/**
 * Canonical evidence normalization for cross-version comparison.
 * Deliberately excludes character offsets/line numbers so shifting paragraphs
 * never breaks carry-over for unchanged passages.
 */
export function normalizeEvidence(text: string): string {
  return text
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2010-\u2015]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeValue(val: string | null | undefined): string | null {
  if (val === null || val === undefined) return null;
  const trimmed = val.replace(/\s+/g, " ").trim();
  return trimmed.length === 0 ? null : trimmed;
}

export function computeEvidenceHash(evidence: string | null | undefined): string | null {
  if (!evidence) return null;
  const normalized = normalizeEvidence(evidence);
  if (!normalized) return null;
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

export function extractSurroundingLine(
  parsedText: string,
  start: number | null | undefined,
  end: number | null | undefined
): string | null {
  if (start === null || start === undefined || end === null || end === undefined) {
    return null;
  }
  if (start < 0 || end > parsedText.length || start >= end) {
    return null;
  }

  let lineStart = parsedText.lastIndexOf("\n", Math.max(0, start - 1));
  lineStart = lineStart === -1 ? 0 : lineStart + 1;

  let lineEnd = parsedText.indexOf("\n", end);
  lineEnd = lineEnd === -1 ? parsedText.length : lineEnd;

  const line = parsedText.slice(lineStart, lineEnd);
  const norm = normalizeEvidence(line);
  return norm.length > 0 ? norm : null;
}

export interface CarryOverCandidate {
  value: string | null;
  evidence: string | null;
  evidenceHash: string | null;
  evidenceStart: number | null;
  evidenceEnd: number | null;
  isGap: boolean;
  gapReason: string | null;
}

export interface PreviousFieldSnapshot extends CarryOverCandidate {
  id: string;
  latestReview: {
    id: string;
    action: ReviewAction;
    correctedValue: string | null;
    note: string | null;
    reviewerName: string;
  } | null;
}

export interface CarryOverDecision {
  unchanged: boolean;
  shouldCarryOver: boolean;
  reviewStatus: ReviewStatus;
  isChangedFromPrev: boolean;
  carryOverSourceValueId: string | null;
  carryOverReview: PreviousFieldSnapshot["latestReview"];
}

export function evaluateCarryOver(params: {
  curr: CarryOverCandidate;
  currParsedText: string;
  prev: PreviousFieldSnapshot | undefined;
  prevParsedText: string | undefined;
}): CarryOverDecision {
  const { curr, currParsedText, prev, prevParsedText } = params;

  if (!prev) {
    return {
      unchanged: false,
      shouldCarryOver: false,
      reviewStatus: "pending",
      isChangedFromPrev: false,
      carryOverSourceValueId: null,
      carryOverReview: null
    };
  }

  const currNormVal = normalizeValue(curr.value);
  const prevNormVal = normalizeValue(prev.value);
  let unchanged = false;

  // Case 1: Both are gaps (neither version contained the field)
  if (curr.isGap && prev.isGap) {
    unchanged = true;
  } else if (!curr.isGap && !prev.isGap) {
    // Case 2a: Direct evidenceHash + normalized value match
    if (
      curr.evidenceHash !== null &&
      prev.evidenceHash !== null &&
      curr.evidenceHash === prev.evidenceHash &&
      currNormVal === prevNormVal
    ) {
      unchanged = true;
    } else if (
      // Case 2b: Quote-boundary jitter resilience (identical surrounding source line)
      currNormVal !== null &&
      currNormVal === prevNormVal &&
      prevParsedText !== undefined &&
      prev.evidence !== null
    ) {
      const currLine = extractSurroundingLine(currParsedText, curr.evidenceStart, curr.evidenceEnd);
      const prevNormEvidence = normalizeEvidence(prev.evidence);
      if (currLine && currLine.includes(prevNormEvidence)) {
        const prevNormText = normalizeEvidence(prevParsedText);
        if (prevNormText.includes(currLine)) {
          unchanged = true;
        }
      }
    }
  }

  if (unchanged) {
    const hasReview = prev.latestReview !== null;
    return {
      unchanged: true,
      shouldCarryOver: hasReview,
      reviewStatus: hasReview ? "carried_over" : "pending",
      isChangedFromPrev: false,
      carryOverSourceValueId: prev.id,
      carryOverReview: hasReview ? prev.latestReview : null
    };
  }

  return {
    unchanged: false,
    shouldCarryOver: false,
    reviewStatus: "pending",
    isChangedFromPrev: true,
    carryOverSourceValueId: prev.id,
    carryOverReview: null
  };
}
