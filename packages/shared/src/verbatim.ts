export interface VerbatimVerificationResult {
  valid: boolean;
  start: number | null;
  end: number | null;
  matchedText: string | null;
}

interface ShadowIndex {
  shadow: string;
  origStarts: number[];
  origEnds: number[];
}

function buildWhitespaceShadow(text: string): ShadowIndex {
  const chars: string[] = [];
  const origStarts: number[] = [];
  const origEnds: number[] = [];

  let i = 0;
  const len = text.length;
  // Skip leading whitespace in shadow so trimmed evidence matches cleanly
  while (i < len && /\s/.test(text[i]!)) {
    i++;
  }

  while (i < len) {
    const ch = text[i]!;
    if (/\s/.test(ch)) {
      const wsStart = i;
      while (i < len && /\s/.test(text[i]!)) {
        i++;
      }
      if (i < len) {
        chars.push(" ");
        origStarts.push(wsStart);
        origEnds.push(i - 1);
      }
    } else {
      chars.push(ch);
      origStarts.push(i);
      origEnds.push(i);
      i++;
    }
  }

  return {
    shadow: chars.join(""),
    origStarts,
    origEnds
  };
}

/**
 * Verifies that `evidence` appears verbatim inside `parsedText`.
 * First checks exact substring match; then falls back to whitespace-collapsed
 * matching (handles PDF line wraps and column alignment spaces without relaxing
 * any non-whitespace character) and maps the match back to exact raw offsets.
 */
export function verifyEvidenceVerbatim(
  parsedText: string,
  evidence: string | null | undefined
): VerbatimVerificationResult {
  if (!evidence) {
    return { valid: false, start: null, end: null, matchedText: null };
  }

  // 1. Exact literal match
  const exactIdx = parsedText.indexOf(evidence);
  if (exactIdx !== -1 && evidence.trim().length > 0) {
    return {
      valid: true,
      start: exactIdx,
      end: exactIdx + evidence.length,
      matchedText: evidence
    };
  }

  // 2. Exact trimmed match
  const trimmed = evidence.trim();
  if (trimmed.length === 0) {
    return { valid: false, start: null, end: null, matchedText: null };
  }
  const trimmedIdx = parsedText.indexOf(trimmed);
  if (trimmedIdx !== -1) {
    return {
      valid: true,
      start: trimmedIdx,
      end: trimmedIdx + trimmed.length,
      matchedText: trimmed
    };
  }

  // 3. Whitespace-collapsed shadow match (preserves every non-whitespace character)
  const normEvidence = trimmed.replace(/\s+/g, " ");
  const { shadow, origStarts, origEnds } = buildWhitespaceShadow(parsedText);
  const shadowIdx = shadow.indexOf(normEvidence);
  if (shadowIdx === -1) {
    return { valid: false, start: null, end: null, matchedText: null };
  }

  const shadowEndIdx = shadowIdx + normEvidence.length - 1;
  const rawStart = origStarts[shadowIdx];
  const rawEndLast = origEnds[shadowEndIdx];
  if (rawStart === undefined || rawEndLast === undefined) {
    return { valid: false, start: null, end: null, matchedText: null };
  }

  const rawEnd = rawEndLast + 1;
  return {
    valid: true,
    start: rawStart,
    end: rawEnd,
    matchedText: parsedText.slice(rawStart, rawEnd)
  };
}
