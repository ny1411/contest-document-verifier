import type { ProgressSummary } from "../lib/api";

export function ProgressBar({
  progress,
  compact = false
}: {
  progress: ProgressSummary;
  compact?: boolean;
}) {
  if (progress.total === 0) {
    return (
      <span className="text-xs text-ink-subtle">Awaiting extracted fields</span>
    );
  }

  const approvedPct = (progress.approved / progress.total) * 100;
  const correctedPct = (progress.corrected / progress.total) * 100;
  const carriedPct = (progress.carriedOver / progress.total) * 100;

  return (
    <div className="space-y-1.5">
      <div className="flex h-2 w-full overflow-hidden rounded-full bg-surface-subtle ring-1 ring-border">
        {approvedPct > 0 && (
          <div
            className="bg-verified transition-all duration-300"
            style={{ width: `${approvedPct}%` }}
            title={`Approved: ${progress.approved}`}
          />
        )}
        {correctedPct > 0 && (
          <div
            className="bg-amber transition-all duration-300"
            style={{ width: `${correctedPct}%` }}
            title={`Corrected: ${progress.corrected}`}
          />
        )}
        {carriedPct > 0 && (
          <div
            className="bg-cobalt transition-all duration-300"
            style={{ width: `${carriedPct}%` }}
            title={`Carried over: ${progress.carriedOver}`}
          />
        )}
      </div>
      {!compact ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-muted tabular-nums">
          <span className="font-medium text-ink">
            {progress.reviewed}/{progress.total} reviewed
          </span>
          {progress.pending > 0 && (
            <span className="text-amber font-medium">{progress.pending} pending</span>
          )}
          {progress.carriedOver > 0 && (
            <span className="text-cobalt">{progress.carriedOver} carried over</span>
          )}
          {progress.corrected > 0 && (
            <span>{progress.corrected} corrected</span>
          )}
          {progress.gaps > 0 && (
            <span className="text-danger font-medium">{progress.gaps} gap{progress.gaps > 1 ? "s" : ""}</span>
          )}
        </div>
      ) : (
        <div className="flex items-center justify-between text-xs text-ink-muted tabular-nums">
          <span>
            {progress.reviewed}/{progress.total} reviewed
          </span>
          <span className="flex items-center gap-2">
            {progress.pending > 0 && (
              <span className="font-medium text-amber">{progress.pending} pending</span>
            )}
            {progress.gaps > 0 && (
              <span className="font-medium text-danger">{progress.gaps} gap</span>
            )}
          </span>
        </div>
      )}
    </div>
  );
}
