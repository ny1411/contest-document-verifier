import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import gsap from "gsap";
import { AlertTriangle, ArrowRight, FileText, Plus, RotateCw } from "lucide-react";
import { useEffect, useRef } from "react";
import { Link } from "react-router-dom";
import { ProgressBar } from "../components/ProgressBar";
import { VersionStatusPill } from "../components/StatusPill";
import { api, formatBytes, formatDocType } from "../lib/api";

export function DocumentsPage() {
  const queryClient = useQueryClient();
  const containerRef = useRef<HTMLDivElement>(null);
  const animatedOnceRef = useRef(false);

  const docsQuery = useQuery({
    queryKey: ["documents"],
    queryFn: api.getDocuments,
    refetchInterval: (query) => {
      const docs = query.state.data?.documents;
      if (!docs) return false;
      const hasInFlight = docs.some(
        (d) =>
          d.latestVersion?.status === "queued" ||
          d.latestVersion?.status === "extracting"
      );
      return hasInFlight ? 1500 : false;
    }
  });

  const retryMutation = useMutation({
    mutationFn: ({ docId, version }: { docId: string; version: number }) =>
      api.retryVersion(docId, version),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["documents"] });
    }
  });

  const documents = docsQuery.data?.documents ?? [];

  useEffect(() => {
    if (animatedOnceRef.current || documents.length === 0 || !containerRef.current) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    animatedOnceRef.current = true;

    const ctx = gsap.context(() => {
      gsap.from("[data-stagger-row]", {
        y: 12,
        opacity: 0,
        duration: 0.35,
        stagger: 0.05,
        ease: "power2.out"
      });
    }, containerRef);

    return () => ctx.revert();
  }, [documents.length]);

  const inFlightCount = documents.filter(
    (d) =>
      d.latestVersion?.status === "queued" ||
      d.latestVersion?.status === "extracting"
  ).length;
  const totalPendingReviews = documents.reduce((acc, d) => acc + d.progress.pending, 0);
  const totalGaps = documents.reduce((acc, d) => acc + d.progress.gaps, 0);
  const failedCount = documents.filter((d) => d.latestVersion?.status === "failed").length;

  return (
    <div ref={containerRef} className="space-y-8">
      <div className="flex flex-col gap-4 border-b border-border pb-6 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-ink">
            Document Review Queue
          </h1>
          <p className="mt-1 text-sm text-ink-muted">
            Inspect LLM extractions against verbatim source passages, resolve flagged gaps, and verify version carry-overs.
          </p>
        </div>
        <Link
          to="/upload"
          className="inline-flex items-center justify-center gap-2 rounded-md bg-cobalt px-4 py-2.5 text-sm font-medium text-white shadow-xs transition-colors hover:bg-cobalt/90"
        >
          <Plus className="h-4 w-4" />
          Upload PDF
        </Link>
      </div>

      {/* 5-second attention summary strip */}
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <div className="rounded-lg border border-border bg-surface p-4">
          <div className="text-xs font-medium text-ink-muted">Documents</div>
          <div className="mt-1 text-2xl font-semibold tabular-nums text-ink">
            {documents.length}
          </div>
        </div>
        <div className="rounded-lg border border-border bg-surface p-4">
          <div className="text-xs font-medium text-ink-muted">Active Extractions</div>
          <div className="mt-1 text-2xl font-semibold tabular-nums text-cobalt">
            {inFlightCount}
          </div>
        </div>
        <div className="rounded-lg border border-border bg-surface p-4">
          <div className="text-xs font-medium text-ink-muted">Fields Pending Review</div>
          <div className="mt-1 text-2xl font-semibold tabular-nums text-amber">
            {totalPendingReviews}
          </div>
        </div>
        <div className="rounded-lg border border-border bg-surface p-4">
          <div className="text-xs font-medium text-ink-muted">
            {failedCount > 0 ? "Gaps / Failed Versions" : "Flagged Gaps"}
          </div>
          <div className="mt-1 text-2xl font-semibold tabular-nums text-danger">
            {totalGaps}
            {failedCount > 0 && (
              <span className="ml-2 text-sm font-medium text-danger">
                ({failedCount} failed)
              </span>
            )}
          </div>
        </div>
      </div>

      {docsQuery.isLoading ? (
        <div className="rounded-lg border border-border bg-surface p-12 text-center text-sm text-ink-muted">
          Loading document queue...
        </div>
      ) : docsQuery.isError ? (
        <div className="rounded-lg border border-danger-border bg-danger-soft p-6 text-sm text-danger">
          Failed to load documents: {docsQuery.error.message}
        </div>
      ) : documents.length === 0 ? (
        <div className="rounded-lg border border-border bg-surface p-12 text-center">
          <FileText className="mx-auto h-9 w-9 text-ink-subtle" />
          <h2 className="mt-3 text-base font-semibold text-ink">No documents yet</h2>
          <p className="mt-1 text-sm text-ink-muted">
            Upload a PDF invoice, lease agreement, or market report to run structured extraction.
          </p>
          <Link
            to="/upload"
            className="mt-5 inline-flex items-center gap-2 rounded-md bg-cobalt px-4 py-2 text-sm font-medium text-white hover:bg-cobalt/90"
          >
            <Plus className="h-4 w-4" />
            Upload first PDF
          </Link>
        </div>
      ) : (
        <div className="overflow-hidden rounded-lg border border-border bg-surface">
          <div className="hidden grid-cols-12 gap-4 border-b border-border bg-surface-subtle/60 px-5 py-3 text-xs font-medium text-ink-muted md:grid">
            <div className="col-span-4">Document</div>
            <div className="col-span-2">Version &amp; Status</div>
            <div className="col-span-4">Review Progress</div>
            <div className="col-span-2 text-right">Action</div>
          </div>

          <div className="divide-y divide-border">
            {documents.map((doc) => {
              const latest = doc.latestVersion;
              const isFailed = latest?.status === "failed";
              return (
                <div
                  key={doc.id}
                  data-stagger-row
                  className="grid grid-cols-1 items-center gap-4 px-5 py-4 transition-colors hover:bg-surface-subtle/35 md:grid-cols-12"
                >
                  <div className="md:col-span-4">
                    <div className="flex items-start gap-3">
                      <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-border bg-canvas text-ink-muted">
                        <FileText className="h-4 w-4" />
                      </span>
                      <div className="min-w-0">
                        <Link
                          to={`/documents/${doc.id}`}
                          className="block truncate text-sm font-semibold text-ink hover:text-cobalt"
                        >
                          {doc.title}
                        </Link>
                        <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-ink-muted">
                          <span className="rounded bg-surface-subtle px-1.5 py-0.5 font-medium text-ink">
                            {formatDocType(doc.type)}
                          </span>
                          <span className="font-mono text-[11px]">{doc.id}</span>
                          {latest && (
                            <span className="tabular-nums">
                              {formatBytes(latest.fileSizeBytes)}
                            </span>
                          )}
                        </div>
                        {isFailed && latest?.lastError && (
                          <div className="mt-1.5 flex items-center gap-1.5 text-xs text-danger">
                            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                            <span className="truncate">{latest.lastError}</span>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 md:col-span-2">
                    <span className="rounded border border-border bg-canvas px-2 py-0.5 font-mono text-xs font-medium text-ink tabular-nums">
                      v{doc.currentVersionNumber}
                    </span>
                    {latest && <VersionStatusPill status={latest.status} />}
                  </div>

                  <div className="md:col-span-4">
                    <ProgressBar progress={doc.progress} compact />
                  </div>

                  <div className="flex items-center justify-end gap-2 md:col-span-2">
                    {isFailed && latest && (
                      <button
                        type="button"
                        onClick={() =>
                          retryMutation.mutate({
                            docId: doc.id,
                            version: latest.versionNumber
                          })
                        }
                        disabled={retryMutation.isPending}
                        className="inline-flex items-center gap-1.5 rounded-md border border-danger-border bg-danger-soft px-3 py-1.5 text-xs font-medium text-danger transition-colors hover:bg-danger/10 disabled:opacity-50"
                      >
                        <RotateCw className="h-3.5 w-3.5" />
                        Retry
                      </button>
                    )}
                    <Link
                      to={`/documents/${doc.id}`}
                      className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface px-3 py-1.5 text-xs font-medium text-ink transition-colors hover:border-cobalt hover:text-cobalt"
                    >
                      {doc.progress.pending > 0 ? "Review" : "Inspect"}
                      <ArrowRight className="h-3.5 w-3.5" />
                    </Link>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
