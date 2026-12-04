import { z } from "zod";

export const DocumentTypeSchema = z.enum(["invoice", "lease", "market_report"]);
export type DocumentType = z.infer<typeof DocumentTypeSchema>;

export const ParseStatusSchema = z.enum(["pending", "parsing", "parsed", "failed"]);
export type ParseStatus = z.infer<typeof ParseStatusSchema>;

export const VersionStatusSchema = z.enum(["queued", "extracting", "extracted", "failed"]);
export type VersionStatus = z.infer<typeof VersionStatusSchema>;

export const JobStatusSchema = z.enum(["queued", "extracting", "completed", "failed"]);
export type JobStatus = z.infer<typeof JobStatusSchema>;

export const ReviewStatusSchema = z.enum(["pending", "approved", "corrected", "carried_over"]);
export type ReviewStatus = z.infer<typeof ReviewStatusSchema>;

export const ReviewActionSchema = z.enum(["approved", "corrected", "carried_over"]);
export type ReviewAction = z.infer<typeof ReviewActionSchema>;

export const FieldDefinitionSchema = z.object({
  field: z.string().min(1),
  type: z.string().min(1)
});
export type FieldDefinition = z.infer<typeof FieldDefinitionSchema>;

export const ExpectedFieldsMapSchema = z.object({
  invoice: z.array(FieldDefinitionSchema),
  lease: z.array(FieldDefinitionSchema),
  market_report: z.array(FieldDefinitionSchema)
});
export type ExpectedFieldsMap = z.infer<typeof ExpectedFieldsMapSchema>;

export const DocumentManifestVersionSchema = z.object({
  version: z.number().int().positive(),
  file: z.string().min(1),
  note: z.string().optional()
});

export const DocumentManifestEntrySchema = z.object({
  id: z.string().min(1),
  type: DocumentTypeSchema,
  title: z.string().min(1),
  versions: z.array(DocumentManifestVersionSchema).min(1)
});
export type DocumentManifestEntry = z.infer<typeof DocumentManifestEntrySchema>;

export interface ExtractionFieldOutput {
  value: string | null;
  evidence: string | null;
  gap_reason: string | null;
}

export interface VerifiedFieldResult {
  fieldName: string;
  fieldType: string;
  value: string | null;
  evidence: string | null;
  evidenceHash: string | null;
  evidenceStart: number | null;
  evidenceEnd: number | null;
  isGap: boolean;
  gapReason: string | null;
}
