import { describe, expect, it } from "vitest";
import { assertValidPdfBuffer, computeEffectiveValue, computeProgressSummary } from "../helpers.js";

describe("api helpers", () => {
  it("computes progress summary accurately across statuses and gaps", () => {
    const summary = computeProgressSummary([
      { reviewStatus: "pending", isGap: false },
      { reviewStatus: "pending", isGap: true },
      { reviewStatus: "approved", isGap: false },
      { reviewStatus: "corrected", isGap: false },
      { reviewStatus: "carried_over", isGap: false }
    ]);
    expect(summary).toEqual({
      total: 5,
      pending: 2,
      approved: 1,
      corrected: 1,
      carriedOver: 1,
      gaps: 1,
      reviewed: 3
    });
  });

  it("prefers correctedValue over original extracted value", () => {
    expect(computeEffectiveValue({ value: "$100" }, { correctedValue: "$105" })).toBe("$105");
    expect(computeEffectiveValue({ value: "$100" }, { correctedValue: null })).toBe("$100");
    expect(computeEffectiveValue({ value: null }, null)).toBeNull();
  });

  it("validates PDF magic bytes", () => {
    expect(() => assertValidPdfBuffer(Buffer.from("%PDF-1.7\n..."), "ok.pdf")).not.toThrow();
    expect(() => assertValidPdfBuffer(Buffer.from("plain text"), "bad.pdf")).toThrow(/%PDF-/);
  });
});
