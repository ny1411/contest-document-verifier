import { clsx } from "clsx";
import { AlertTriangle, CheckCircle2, Clock, GitCompare, Loader2, Pencil, RotateCcw } from "lucide-react";
import type { ReviewStatus, VersionStatus } from "../lib/api";

export function VersionStatusPill({ status }: { status: VersionStatus }) {
  const styles: Record<VersionStatus, string> = {
    queued: "bg-surface-subtle text-ink-muted border-border",
    extracting: "bg-cobalt-soft text-cobalt border-cobalt-border",
    extracted: "bg-verified-soft text-verified border-verified-border",
    failed: "bg-danger-soft text-danger border-danger-border"
  };

  const labels: Record<VersionStatus, string> = {
    queued: "Queued",
    extracting: "Extracting",
    extracted: "Extracted",
    failed: "Failed"
  };

  return (
    <span
      className={clsx(
        "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium",
        styles[status]
      )}
    >
      {status === "queued" && <Clock className="h-3 w-3" />}
      {status === "extracting" && <Loader2 className="h-3 w-3 animate-spin" />}
      {status === "extracted" && <CheckCircle2 className="h-3 w-3" />}
      {status === "failed" && <AlertTriangle className="h-3 w-3" />}
      {labels[status]}
    </span>
  );
}

export function ReviewStatusPill({
  status,
  isGap,
  isChangedFromPrev
}: {
  status: ReviewStatus;
  isGap?: boolean;
  isChangedFromPrev?: boolean;
}) {
  const styles: Record<ReviewStatus, string> = {
    pending: "bg-surface-subtle text-ink border-border-strong",
    approved: "bg-verified-soft text-verified border-verified-border",
    corrected: "bg-amber-soft text-amber border-amber-border",
    carried_over: "bg-cobalt-soft text-cobalt border-cobalt-border"
  };

  const labels: Record<ReviewStatus, string> = {
    pending: "Needs Review",
    approved: "Approved",
    corrected: "Corrected",
    carried_over: "Carried Over"
  };

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span
        className={clsx(
          "inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-medium",
          styles[status]
        )}
      >
        {status === "approved" && <CheckCircle2 className="h-3 w-3" />}
        {status === "corrected" && <Pencil className="h-3 w-3" />}
        {status === "carried_over" && <RotateCcw className="h-3 w-3" />}
        {status === "pending" && <Clock className="h-3 w-3" />}
        {labels[status]}
      </span>
      {isChangedFromPrev && (
        <span className="inline-flex items-center gap-1 rounded-full border border-amber-border bg-amber-soft px-2 py-0.5 text-xs font-medium text-amber">
          <GitCompare className="h-3 w-3" />
          Changed
        </span>
      )}
      {isGap && (
        <span className="inline-flex items-center gap-1 rounded-full border border-danger-border bg-danger-soft px-2 py-0.5 text-xs font-medium text-danger">
          <AlertTriangle className="h-3 w-3" />
          Gap
        </span>
      )}
    </div>
  );
}
