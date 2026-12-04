import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { clsx } from "clsx";
import gsap from "gsap";
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  FileText,
  FileUp,
  GitCompare,
  Loader2,
  Pencil,
  Quote,
  RotateCw,
  X
} from "lucide-react";
import { motion } from "motion/react";
import { useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { ProgressBar } from "../components/ProgressBar";
import { ReviewStatusPill, VersionStatusPill } from "../components/StatusPill";
import {
  api,
  formatDocType,
  formatFieldLabel,
  type ExtractedValueItem
} from "../lib/api";

type FilterMode = "all" | "pending" | "changed" | "carried_over" | "gaps";
type SourceTab = "text" | "pdf";

function renderHighlightedText(
  parsedText: string,
  values: ExtractedValueItem[],
  selectedFieldId: string | null,
  activeMarkRef: React.RefObject<HTMLElement | null>
): ReactNode {
  const ranges = values
    .filter(
      (v): v is ExtractedValueItem & { evidenceStart: number; evidenceEnd: number } =>
        !v.isGap &&
        v.evidenceStart !== null &&
        v.evidenceEnd !== null &&
        v.evidenceStart >= 0 &&
        v.evidenceEnd <= parsedText.length &&
        v.evidenceStart < v.evidenceEnd
    )
    .sort((a, b) => a.evidenceStart - b.evidenceStart);

  // Deduplicate overlapping ranges, preferring selectedFieldId
  const nonOverlapping: typeof ranges = [];
  for (const r of ranges) {
    const last = nonOverlapping[nonOverlapping.length - 1];
    if (!last || r.evidenceStart >= last.evidenceEnd) {
      nonOverlapping.push(r);
    } else if (r.id === selectedFieldId) {
      nonOverlapping[nonOverlapping.length - 1] = r;
    }
  }

  if (nonOverlapping.length === 0) {
    return parsedText;
  }

  const segments: ReactNode[] = [];
  let cursor = 0;

  for (const r of nonOverlapping) {
    if (r.evidenceStart > cursor) {
      segments.push(
        <span key={`plain-${cursor}`}>{parsedText.slice(cursor, r.evidenceStart)}</span>
      );
    }
    const isActive = r.id === selectedFieldId;
    segments.push(
      <mark
        key={`mark-${r.id}-${r.evidenceStart}`}
        ref={isActive ? activeMarkRef : undefined}
        data-field-mark={r.id}
        className={clsx(
          "rounded-xs px-0.5 transition-colors",
          isActive
            ? "bg-amber-200/90 text-ink ring-2 ring-amber"
            : "bg-cobalt-soft text-ink underline decoration-cobalt/50 decoration-dotted underline-offset-2"
        )}
      >
        {parsedText.slice(r.evidenceStart, r.evidenceEnd)}
      </mark>
    );
    cursor = r.evidenceEnd;
  }

  if (cursor < parsedText.length) {
    segments.push(<span key={`plain-end-${cursor}`}>{parsedText.slice(cursor)}</span>);
  }

  return segments;
}

export function DocumentDetailPage() {
  const { id = "" } = useParams<{ id: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();

  const versionParam = searchParams.get("version");
  const requestedVersion = versionParam ? Number.parseInt(versionParam, 10) : undefined;

  const [filterMode, setFilterMode] = useState<FilterMode>("all");
  const [sourceTab, setSourceTab] = useState<SourceTab>("text");
  const [selectedFieldId, setSelectedFieldId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [correctedInput, setCorrectedInput] = useState("");
  const [noteInput, setNoteInput] = useState("");
  const [uploadError, setUploadError] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const activeMarkRef = useRef<HTMLElement | null>(null);

  const docQuery = useQuery({
    queryKey: ["document", id, requestedVersion ?? "latest"],
    queryFn: () =>
      api.getDocument(
        id,
        Number.isFinite(requestedVersion) ? requestedVersion : undefined
      ),
    enabled: Boolean(id),
    refetchInterval: (query) => {
      const data = query.state.data;
      if (!data) return false;
      const anyActive = data.versions.some(
        (v) => v.status === "queued" || v.status === "extracting"
      );
      return anyActive ? 1500 : false;
    }
  });

  const reviewMutation = useMutation({
    mutationFn: ({
      valueId,
      action,
      correctedValue,
      note
    }: {
      valueId: string;
      action: "approve" | "correct";
      correctedValue?: string;
      note?: string;
    }) => api.reviewValue(valueId, { action, correctedValue, note }),
    onSuccess: async () => {
      setEditingId(null);
      setCorrectedInput("");
      setNoteInput("");
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["document", id] }),
        queryClient.invalidateQueries({ queryKey: ["documents"] })
      ]);
    }
  });

  const newVersionMutation = useMutation({
    mutationFn: (file: File) => api.uploadNewVersion(id, file),
    onSuccess: async (res) => {
      setUploadError(null);
      setSearchParams({ version: String(res.currentVersionNumber) });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["document", id] }),
        queryClient.invalidateQueries({ queryKey: ["documents"] })
      ]);
    },
    onError: (err) => {
      setUploadError(err.message);
    }
  });

  const retryMutation = useMutation({
    mutationFn: (versionNumber: number) => api.retryVersion(id, versionNumber),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["document", id] }),
        queryClient.invalidateQueries({ queryKey: ["documents"] })
      ]);
    }
  });

  const doc = docQuery.data;
  const activeVersion = doc?.activeVersion;

  const filteredValues = useMemo(() => {
    const vals = activeVersion?.values ?? [];
    switch (filterMode) {
      case "pending":
        return vals.filter((v) => v.reviewStatus === "pending");
      case "changed":
        return vals.filter((v) => v.isChangedFromPrev);
      case "carried_over":
        return vals.filter((v) => v.reviewStatus === "carried_over");
      case "gaps":
        return vals.filter((v) => v.isGap);
      default:
        return vals;
    }
  }, [activeVersion?.values, filterMode]);

  // Smoothly scroll to and pulse evidence quote when selected
  useEffect(() => {
    if (!selectedFieldId || sourceTab !== "text") return;
    const el = activeMarkRef.current;
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "center" });

    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const anim = gsap.fromTo(
      el,
      { backgroundColor: "#fde68a" },
      {
        backgroundColor: "#fef08a",
        duration: 0.45,
        yoyo: true,
        repeat: 1,
        ease: "power1.inOut"
      }
    );
    return () => {
      anim.kill();
    };
  }, [selectedFieldId, sourceTab]);

  const handleVersionUploadChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      newVersionMutation.mutate(file);
    }
    e.target.value = "";
  };

  if (docQuery.isLoading) {
    return (
      <div className="rounded-lg border border-border bg-surface p-12 text-center text-sm text-ink-muted">
        Loading document details...
      </div>
    );
  }

  if (docQuery.isError || !doc || !activeVersion) {
    return (
      <div className="space-y-4">
        <Link
          to="/"
          className="inline-flex items-center gap-1.5 text-sm font-medium text-ink-muted hover:text-ink"
        >
          <ArrowLeft className="h-4 w-4" />
          Back to documents
        </Link>
        <div className="rounded-lg border border-danger-border bg-danger-soft p-6 text-sm text-danger">
          {docQuery.error?.message ?? "Document not found"}
        </div>
      </div>
    );
  }

  const filterCounts: Record<FilterMode, number> = {
    all: activeVersion.values.length,
    pending: activeVersion.values.filter((v) => v.reviewStatus === "pending").length,
    changed: activeVersion.values.filter((v) => v.isChangedFromPrev).length,
    carried_over: activeVersion.values.filter((v) => v.reviewStatus === "carried_over").length,
    gaps: activeVersion.values.filter((v) => v.isGap).length
  };

  return (
    <div className="space-y-6">
      {/* Top workstation header */}
      <div className="rounded-lg border border-border bg-surface p-5">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="space-y-1.5">
            <Link
              to="/"
              className="inline-flex items-center gap-1.5 text-xs font-medium text-ink-muted hover:text-ink"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              All Documents
            </Link>
            <div className="flex flex-wrap items-center gap-2.5">
              <h1 className="text-xl font-semibold tracking-tight text-ink">
                {doc.title}
              </h1>
              <span className="rounded bg-surface-subtle px-2 py-0.5 text-xs font-medium text-ink">
                {formatDocType(doc.type)}
              </span>
              <VersionStatusPill status={activeVersion.status} />
            </div>
            <div className="flex flex-wrap items-center gap-3 text-xs text-ink-muted">
              <span className="font-mono">{doc.id}</span>
              <span>File: {activeVersion.fileName}</span>
              {activeVersion.pageCount !== null && (
                <span>
                  {activeVersion.pageCount} page{activeVersion.pageCount === 1 ? "" : "s"}
                </span>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {/* Version Switcher */}
            <div className="flex items-center gap-1 rounded-md border border-border bg-canvas p-1">
              {doc.versions.map((ver) => {
                const isSelected = ver.versionNumber === activeVersion.versionNumber;
                return (
                  <button
                    key={ver.id}
                    type="button"
                    onClick={() => {
                      setSelectedFieldId(null);
                      setEditingId(null);
                      setSearchParams({ version: String(ver.versionNumber) });
                    }}
                    className={clsx(
                      "inline-flex items-center gap-1.5 rounded px-2.5 py-1 font-mono text-xs font-medium transition-colors",
                      isSelected
                        ? "bg-surface text-ink shadow-xs ring-1 ring-border"
                        : "text-ink-muted hover:text-ink"
                    )}
                  >
                    v{ver.versionNumber}
                    {(ver.status === "queued" || ver.status === "extracting") && (
                      <Loader2 className="h-3 w-3 animate-spin text-cobalt" />
                    )}
                    {ver.status === "failed" && (
                      <AlertTriangle className="h-3 w-3 text-danger" />
                    )}
                  </button>
                );
              })}
            </div>

            {/* Inline Upload New Version */}
            <input
              ref={fileInputRef}
              type="file"
              accept="application/pdf,.pdf"
              className="hidden"
              onChange={handleVersionUploadChange}
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={newVersionMutation.isPending}
              className="inline-flex items-center gap-1.5 rounded-md bg-cobalt px-3.5 py-2 text-xs font-medium text-white transition-colors hover:bg-cobalt/90 disabled:opacity-50"
            >
              <FileUp className="h-3.5 w-3.5" />
              {newVersionMutation.isPending
                ? "Uploading..."
                : `Upload v${doc.currentVersionNumber + 1}`}
            </button>
          </div>
        </div>

        {uploadError && (
          <div className="mt-4 rounded-md border border-danger-border bg-danger-soft px-3.5 py-2 text-xs text-danger">
            Failed to upload new version: {uploadError}
          </div>
        )}

        {activeVersion.status === "failed" && (
          <div className="mt-4 flex flex-col items-start justify-between gap-3 rounded-md border border-danger-border bg-danger-soft px-4 py-3 sm:flex-row sm:items-center">
            <div className="flex items-start gap-2 text-sm text-danger">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <div>
                <div className="font-semibold">
                  Version {activeVersion.versionNumber} extraction failed
                </div>
                <div className="text-xs">{activeVersion.lastError ?? "Unknown error"}</div>
              </div>
            </div>
            <button
              type="button"
              onClick={() => retryMutation.mutate(activeVersion.versionNumber)}
              disabled={retryMutation.isPending}
              className="inline-flex items-center gap-1.5 rounded-md bg-danger px-3 py-1.5 text-xs font-medium text-white hover:bg-danger/90 disabled:opacity-50"
            >
              <RotateCw className="h-3.5 w-3.5" />
              Retry Extraction
            </button>
          </div>
        )}

        <div className="mt-4 border-t border-border pt-4">
          <ProgressBar progress={activeVersion.progress} />
        </div>
      </div>

      {/* Filter Pills */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-border bg-surface p-1">
          {(
            [
              ["all", "All Fields"],
              ["pending", "Needs Review"],
              ["changed", "Changed"],
              ["carried_over", "Carried Over"],
              ["gaps", "Gaps"]
            ] as Array<[FilterMode, string]>
          ).map(([mode, label]) => {
            const active = filterMode === mode;
            return (
              <button
                key={mode}
                type="button"
                onClick={() => setFilterMode(mode)}
                className={clsx(
                  "relative rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
                  active ? "text-ink" : "text-ink-muted hover:text-ink"
                )}
              >
                {active && (
                  <motion.span
                    layoutId="filter-pill"
                    transition={{ type: "spring", stiffness: 450, damping: 35 }}
                    className="absolute inset-0 rounded-md bg-surface-subtle ring-1 ring-border"
                  />
                )}
                <span className="relative z-10 flex items-center gap-1.5">
                  {label}
                  <span className="font-mono text-[11px] text-ink-muted tabular-nums">
                    {filterCounts[mode]}
                  </span>
                </span>
              </button>
            );
          })}
        </div>

        <div className="text-xs text-ink-muted">
          Click any source quote to locate and highlight it in the document text.
        </div>
      </div>

      {/* Split-Pane Review Workstation */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Left Pane: Field Verification Cards */}
        <div
          data-lenis-prevent
          className="space-y-4 lg:col-span-6 lg:max-h-[calc(100vh-14rem)] lg:overflow-y-auto lg:pr-1"
        >
          {activeVersion.status === "queued" || activeVersion.status === "extracting" ? (
            <div className="rounded-lg border border-cobalt-border bg-surface p-6">
              <div className="flex items-center gap-3">
                <Loader2 className="h-5 w-5 animate-spin text-cobalt" />
                <div>
                  <div className="text-sm font-semibold text-ink">
                    {activeVersion.parseStatus !== "parsed"
                      ? `Parsing PDF text for v${activeVersion.versionNumber}...`
                      : `Extracting structured fields via Ollama for v${activeVersion.versionNumber}...`}
                  </div>
                  <div className="mt-0.5 text-xs text-ink-muted">
                    Polling automatically every 1.5 seconds.
                    {activeVersion.versionNumber > 1 &&
                      " If an earlier version is still extracting, this version waits cleanly for deterministic carry-over."}
                  </div>
                </div>
              </div>
            </div>
          ) : filteredValues.length === 0 ? (
            <div className="rounded-lg border border-border bg-surface p-8 text-center text-sm text-ink-muted">
              No fields match the selected filter.
            </div>
          ) : (
            filteredValues.map((item) => {
              const isSelected = selectedFieldId === item.id;
              const isEditing = editingId === item.id;
              const hasCorrectionDiff =
                item.latestReview?.correctedValue !== null &&
                item.latestReview?.correctedValue !== undefined &&
                item.value !== null;

              return (
                <div
                  key={item.id}
                  className={clsx(
                    "rounded-lg border bg-surface p-4 transition-colors",
                    isSelected
                      ? "border-cobalt ring-1 ring-cobalt/25"
                      : "border-border"
                  )}
                >
                  {/* Card Header */}
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <div className="flex items-center gap-2">
                        <h3 className="text-sm font-semibold text-ink">
                          {formatFieldLabel(item.fieldName)}
                        </h3>
                        <span className="rounded bg-canvas px-1.5 py-0.5 font-mono text-[11px] text-ink-subtle">
                          {item.fieldType}
                        </span>
                      </div>
                    </div>
                    <ReviewStatusPill
                      status={item.reviewStatus}
                      isGap={item.isGap}
                      isChangedFromPrev={item.isChangedFromPrev}
                    />
                  </div>

                  {/* Extracted Value OR Gap Card */}
                  <div className="mt-3">
                    {item.isGap && item.effectiveValue === null ? (
                      <div className="rounded-md border border-danger-border bg-danger-soft px-3.5 py-2.5">
                        <div className="text-xs font-semibold text-danger">
                          Gap — No verified value extracted
                        </div>
                        <div className="mt-1 text-xs text-ink">
                          {item.gapReason ?? "Field not found in document"}
                        </div>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-baseline gap-2.5">
                        <span className="text-lg font-semibold text-ink tabular-nums">
                          {item.effectiveValue}
                        </span>
                        {hasCorrectionDiff && (
                          <span className="text-xs text-ink-muted line-through">
                            LLM: {item.value}
                          </span>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Verbatim Evidence Quote */}
                  {item.evidence && (
                    <button
                      type="button"
                      onClick={() => {
                        setSourceTab("text");
                        setSelectedFieldId(item.id);
                      }}
                      className={clsx(
                        "mt-3 flex w-full items-start gap-2 rounded-md border px-3 py-2 text-left transition-colors",
                        isSelected
                          ? "border-cobalt bg-cobalt-soft/60"
                          : "border-border bg-canvas hover:border-cobalt/60"
                      )}
                    >
                      <Quote className="mt-0.5 h-3.5 w-3.5 shrink-0 text-cobalt" />
                      <span className="font-mono text-xs leading-relaxed text-ink">
                        {item.evidence}
                      </span>
                    </button>
                  )}

                  {/* Review note / carry-over provenance */}
                  {item.latestReview && (
                    <div className="mt-2.5 flex flex-wrap items-center gap-2 text-xs text-ink-muted">
                      <span>
                        {item.reviewStatus === "carried_over"
                          ? `Carried over from v${item.previousValue?.versionNumber ?? activeVersion.versionNumber - 1}`
                          : `Reviewed (${item.latestReview.action})`}
                        {item.latestReview.reviewerName ? ` by ${item.latestReview.reviewerName}` : ""}
                      </span>
                      {item.latestReview.note && (
                        <span className="rounded bg-surface-subtle px-2 py-0.5 text-ink">
                          Note: {item.latestReview.note}
                        </span>
                      )}
                    </div>
                  )}

                  {/* Side-by-side Previous Version Comparison when Changed */}
                  {item.isChangedFromPrev && item.previousValue && (
                    <div className="mt-3 rounded-md border border-amber-border bg-amber-soft/70 px-3.5 py-2.5 text-xs">
                      <div className="flex items-center gap-1.5 font-semibold text-amber">
                        <GitCompare className="h-3.5 w-3.5" />
                        Previous version (v{item.previousValue.versionNumber})
                      </div>
                      <div className="mt-1.5 grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <div>
                          <span className="text-ink-muted">Prior value: </span>
                          <span className="font-medium text-ink tabular-nums">
                            {item.previousValue.effectiveValue ?? "Gap"}
                          </span>
                        </div>
                        <div>
                          <span className="text-ink-muted">Prior review: </span>
                          <span className="font-medium text-ink">
                            {item.previousValue.reviewStatus}
                          </span>
                          {item.previousValue.latestReview?.note && (
                            <span className="text-ink-muted">
                              {" "}
                              ({item.previousValue.latestReview.note})
                            </span>
                          )}
                        </div>
                      </div>
                      {item.previousValue.evidence && (
                        <div className="mt-1.5 font-mono text-[11px] text-ink-muted">
                          &ldquo;{item.previousValue.evidence}&rdquo;
                        </div>
                      )}
                    </div>
                  )}

                  {/* Inline Correction Form or Approve/Correct Controls */}
                  {isEditing ? (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (!correctedInput.trim()) return;
                        reviewMutation.mutate({
                          valueId: item.id,
                          action: "correct",
                          correctedValue: correctedInput.trim(),
                          note: noteInput.trim() || undefined
                        });
                      }}
                      className="mt-4 space-y-2.5 border-t border-border pt-3"
                    >
                      <div>
                        <label className="block text-xs font-medium text-ink">
                          Corrected Value
                        </label>
                        <input
                          type="text"
                          required
                          value={correctedInput}
                          onChange={(e) => setCorrectedInput(e.target.value)}
                          placeholder="Enter verified value"
                          className="mt-1 w-full rounded-md border border-border bg-surface px-2.5 py-1.5 text-sm text-ink focus:border-cobalt focus:outline-none"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-ink">
                          Note <span className="text-ink-subtle">(optional)</span>
                        </label>
                        <input
                          type="text"
                          value={noteInput}
                          onChange={(e) => setNoteInput(e.target.value)}
                          placeholder="Reason for correction"
                          className="mt-1 w-full rounded-md border border-border bg-surface px-2.5 py-1.5 text-sm text-ink focus:border-cobalt focus:outline-none"
                        />
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="submit"
                          disabled={reviewMutation.isPending}
                          className="inline-flex items-center gap-1.5 rounded-md bg-cobalt px-3 py-1.5 text-xs font-medium text-white hover:bg-cobalt/90 disabled:opacity-50"
                        >
                          <Check className="h-3.5 w-3.5" />
                          Save Correction
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setEditingId(null);
                            setCorrectedInput("");
                            setNoteInput("");
                          }}
                          className="inline-flex items-center gap-1 rounded-md border border-border px-2.5 py-1.5 text-xs font-medium text-ink-muted hover:text-ink"
                        >
                          <X className="h-3.5 w-3.5" />
                          Cancel
                        </button>
                      </div>
                    </form>
                  ) : (
                    <div className="mt-3.5 flex flex-wrap items-center gap-2 border-t border-border pt-3">
                      <button
                        type="button"
                        onClick={() =>
                          reviewMutation.mutate({
                            valueId: item.id,
                            action: "approve"
                          })
                        }
                        disabled={reviewMutation.isPending}
                        className="inline-flex items-center gap-1.5 rounded-md border border-verified-border bg-verified-soft px-3 py-1.5 text-xs font-medium text-verified transition-colors hover:bg-verified hover:text-white disabled:opacity-50"
                      >
                        <Check className="h-3.5 w-3.5" />
                        {item.isGap ? "Confirm Gap" : "Approve"}
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          setEditingId(item.id);
                          setCorrectedInput(item.effectiveValue ?? "");
                          setNoteInput(item.latestReview?.note ?? "");
                        }}
                        className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface px-3 py-1.5 text-xs font-medium text-ink transition-colors hover:border-border-strong"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                        Correct
                      </button>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* Right Pane: Source Text (Highlighted) + PDF Preview */}
        <div className="lg:col-span-6">
          <div className="flex flex-col overflow-hidden rounded-lg border border-border bg-surface lg:h-[calc(100vh-14rem)]">
            <div className="flex items-center justify-between border-b border-border bg-surface-subtle/60 px-4 py-2.5">
              <div className="flex items-center gap-1 rounded-md border border-border bg-canvas p-0.5">
                {(
                  [
                    ["text", "Extracted Text"],
                    ["pdf", "Original PDF"]
                  ] as Array<[SourceTab, string]>
                ).map(([tab, label]) => {
                  const active = sourceTab === tab;
                  return (
                    <button
                      key={tab}
                      type="button"
                      onClick={() => setSourceTab(tab)}
                      className={clsx(
                        "relative rounded px-3 py-1 text-xs font-medium transition-colors",
                        active ? "text-ink" : "text-ink-muted hover:text-ink"
                      )}
                    >
                      {active && (
                        <motion.span
                          layoutId="source-tab"
                          transition={{ type: "spring", stiffness: 450, damping: 35 }}
                          className="absolute inset-0 rounded bg-surface shadow-xs ring-1 ring-border"
                        />
                      )}
                      <span className="relative z-10">{label}</span>
                    </button>
                  );
                })}
              </div>

              <span className="font-mono text-xs text-ink-muted">
                v{activeVersion.versionNumber} source
              </span>
            </div>

            {sourceTab === "text" ? (
              <div
                data-lenis-prevent
                className="flex-1 overflow-auto p-5"
              >
                {activeVersion.parsedText ? (
                  <pre className="whitespace-pre-wrap font-mono text-xs leading-relaxed text-ink">
                    {renderHighlightedText(
                      activeVersion.parsedText,
                      activeVersion.values,
                      selectedFieldId,
                      activeMarkRef
                    )}
                  </pre>
                ) : (
                  <div className="flex h-full min-h-[260px] flex-col items-center justify-center text-center text-sm text-ink-muted">
                    <FileText className="h-8 w-8 text-ink-subtle" />
                    <p className="mt-2">
                      {activeVersion.parseStatus === "failed"
                        ? "PDF parsing failed for this version."
                        : "Waiting for MuPDF parser worker to extract version text..."}
                    </p>
                  </div>
                )}
              </div>
            ) : (
              <iframe
                title={`${doc.title} v${activeVersion.versionNumber} PDF`}
                src={api.getPdfUrl(doc.id, activeVersion.versionNumber)}
                className="min-h-[600px] w-full flex-1 border-0 bg-canvas"
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
