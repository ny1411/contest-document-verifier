export type DocumentType = "invoice" | "lease" | "market_report";
export type ParseStatus = "pending" | "parsing" | "parsed" | "failed";
export type VersionStatus = "queued" | "extracting" | "extracted" | "failed";
export type ReviewStatus = "pending" | "approved" | "corrected" | "carried_over";
export type ReviewAction = "approved" | "corrected" | "carried_over";

export interface FieldDefinition {
  field: string;
  type: string;
}

export type ExpectedFieldsMap = Record<DocumentType, FieldDefinition[]>;

export interface ProgressSummary {
  total: number;
  pending: number;
  approved: number;
  corrected: number;
  carriedOver: number;
  gaps: number;
  reviewed: number;
}

export interface VersionSummary {
  id: string;
  versionNumber: number;
  fileName: string;
  fileSizeBytes: number;
  pageCount: number | null;
  parseStatus: ParseStatus;
  status: VersionStatus;
  lastError: string | null;
  createdAt: string;
  extractedAt: string | null;
}

export interface DocumentListItem {
  id: string;
  type: DocumentType;
  title: string;
  currentVersionNumber: number;
  versionCount: number;
  createdAt: string;
  updatedAt: string;
  latestVersion: VersionSummary | null;
  progress: ProgressSummary;
}

export interface ReviewRecord {
  id: string;
  action: ReviewAction;
  correctedValue: string | null;
  note: string | null;
  reviewerName: string;
  carriedFromReviewId?: string | null;
  createdAt: string;
}

export interface PreviousValueSnapshot {
  id: string;
  versionNumber: number;
  value: string | null;
  effectiveValue: string | null;
  evidence: string | null;
  isGap: boolean;
  gapReason: string | null;
  reviewStatus: ReviewStatus;
  latestReview: Omit<ReviewRecord, "carriedFromReviewId"> | null;
}

export interface ExtractedValueItem {
  id: string;
  fieldName: string;
  fieldType: string;
  value: string | null;
  effectiveValue: string | null;
  evidence: string | null;
  evidenceHash: string | null;
  evidenceStart: number | null;
  evidenceEnd: number | null;
  isGap: boolean;
  gapReason: string | null;
  reviewStatus: ReviewStatus;
  isChangedFromPrev: boolean;
  latestReview: ReviewRecord | null;
  reviewHistory: ReviewRecord[];
  previousValue: PreviousValueSnapshot | null;
}

export interface ExtractionJobSummary {
  id: string;
  attemptNumber: number;
  status: "queued" | "extracting" | "completed" | "failed";
  modelName: string;
  errorMessage: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
}

export interface DocumentDetailResponse {
  id: string;
  type: DocumentType;
  title: string;
  currentVersionNumber: number;
  createdAt: string;
  updatedAt: string;
  versions: VersionSummary[];
  activeVersion: VersionSummary & {
    parsedText: string | null;
    progress: ProgressSummary;
    jobs: ExtractionJobSummary[];
    values: ExtractedValueItem[];
  };
}

export interface HealthResponse {
  status: "ok" | "degraded_llm" | "unhealthy";
  checks: {
    postgres: boolean;
    redis: boolean;
    minio: boolean;
    ollama: {
      ok: boolean;
      modelLoaded: boolean;
      model: string;
    };
  };
  timestamp: string;
}

export const API_BASE_URL = (
  import.meta.env.VITE_API_URL ?? "http://localhost:3001"
).replace(/\/+$/, "");

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE_URL}${path}`, init);
  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    try {
      const data = (await res.json()) as { error?: string };
      if (data.error) message = data.error;
    } catch {
      // Ignore JSON parse failures
    }
    throw new Error(message);
  }
  return (await res.json()) as T;
}

export const api = {
  getHealth: () => requestJson<HealthResponse>("/health"),
  getSchemaFields: () => requestJson<ExpectedFieldsMap>("/schema/fields"),
  getDocuments: () => requestJson<{ documents: DocumentListItem[] }>("/documents"),
  getDocument: (id: string, version?: number) => {
    const query = version !== undefined ? `?version=${version}` : "";
    return requestJson<DocumentDetailResponse>(`/documents/${encodeURIComponent(id)}${query}`);
  },
  getPdfUrl: (id: string, version: number) =>
    `${API_BASE_URL}/documents/${encodeURIComponent(id)}/versions/${version}/pdf`,
  uploadDocument: async (params: {
    file: File;
    type: DocumentType;
    title?: string;
    id?: string;
  }) => {
    const form = new FormData();
    form.append("type", params.type);
    if (params.title?.trim()) form.append("title", params.title.trim());
    if (params.id?.trim()) form.append("id", params.id.trim());
    form.append("file", params.file);
    return requestJson<{ id: string }>("/documents", {
      method: "POST",
      body: form
    });
  },
  uploadNewVersion: async (documentId: string, file: File) => {
    const form = new FormData();
    form.append("file", file);
    return requestJson<{ documentId: string; currentVersionNumber: number }>(
      `/documents/${encodeURIComponent(documentId)}/versions`,
      {
        method: "POST",
        body: form
      }
    );
  },
  retryVersion: (documentId: string, versionNumber: number) =>
    requestJson<{ status: string }>(
      `/documents/${encodeURIComponent(documentId)}/versions/${versionNumber}/retry`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}"
      }
    ),
  reviewValue: (
    valueId: string,
    payload: {
      action: "approve" | "correct";
      correctedValue?: string;
      note?: string;
      reviewerName?: string;
    }
  ) =>
    requestJson(`/values/${encodeURIComponent(valueId)}/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    })
};

export function formatFieldLabel(fieldName: string): string {
  return fieldName
    .split("_")
    .map((part) => (part === "1br" ? "1BR" : part.charAt(0).toUpperCase() + part.slice(1)))
    .join(" ");
}

export function formatDocType(type: DocumentType): string {
  switch (type) {
    case "invoice":
      return "Invoice";
    case "lease":
      return "Lease";
    case "market_report":
      return "Market Report";
  }
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
