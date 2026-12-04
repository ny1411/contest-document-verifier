import { z } from "zod";
import type { DocumentType, ExtractionFieldOutput, FieldDefinition } from "./types.js";

const FieldOutputSchema = z.object({
  value: z.string().nullable(),
  evidence: z.string().nullable(),
  gap_reason: z.string().nullable()
});

export function buildExtractionZodSchema(fields: FieldDefinition[]) {
  const shape: Record<string, typeof FieldOutputSchema> = {};
  for (const def of fields) {
    shape[def.field] = FieldOutputSchema;
  }
  return z.object(shape);
}

export function buildExtractionJsonSchema(fields: FieldDefinition[]): Record<string, unknown> {
  const schema = buildExtractionZodSchema(fields);
  const jsonSchema = z.toJSONSchema(schema, { target: "draft-2020-12" }) as Record<string, unknown>;
  // Remove $schema if present so Ollama's JSON-schema grammar engine handles it cleanly
  delete jsonSchema["$schema"];
  return jsonSchema;
}

export function parseStructuredExtraction(
  fields: FieldDefinition[],
  rawJson: string
): Record<string, ExtractionFieldOutput> {
  const parsed = JSON.parse(rawJson) as unknown;
  const schema = buildExtractionZodSchema(fields);
  return schema.parse(parsed) as Record<string, ExtractionFieldOutput>;
}

export function buildExtractionPrompt(
  docType: DocumentType,
  fields: FieldDefinition[],
  parsedText: string
): { systemPrompt: string; userPrompt: string } {
  const fieldList = fields
    .map((f) => `- "${f.field}" (type: ${f.type})`)
    .join("\n");

  const systemPrompt = [
    "You are a precision document verification extractor.",
    "Extract ONLY information explicitly present in the provided document text.",
    "STRICT ANTI-HALLUCINATION RULES:",
    "1. Every extracted non-null value MUST include an 'evidence' string copied VERBATIM and CONTIGUOUSLY from the document text — do NOT skip middle words, summarize, or splice distant fragments together.",
    "2. The 'evidence' passage MUST directly contain the exact extracted value substring itself (e.g., if text says 'between Acme Corp (\"Seller\") and Jane Doe (\"Buyer\")', evidence for buyer_name must be 'Jane Doe (\"Buyer\")' or the full sentence, NEVER 'Seller (\"Buyer\")').",
    "3. If a field is NOT explicitly stated in the document text, you MUST set value: null, evidence: null, and provide a concise, factual gap_reason explaining what is missing.",
    "4. NEVER guess, infer, calculate unstated totals, or fabricate quotes.",
    "5. Output valid JSON strictly matching the provided JSON Schema."
  ].join("\n");

  const userPrompt = [
    `Document type: ${docType}`,
    "",
    "Fields to extract:",
    fieldList,
    "",
    "For each field return an object with:",
    '- "value": concise extracted value string (or null if missing)',
    '- "evidence": a SINGLE contiguous, word-for-word substring copied from the document text that explicitly contains the extracted value itself (never omit the extracted value, never abbreviate, and never splice distant words together; null if missing)',
    '- "gap_reason": null if found, otherwise a concise reason why the field could not be found in the document',
    "",
    "=== DOCUMENT TEXT START ===",
    parsedText,
    "=== DOCUMENT TEXT END ==="
  ].join("\n");

  return { systemPrompt, userPrompt };
}
