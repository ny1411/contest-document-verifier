import { useQuery } from "@tanstack/react-query";
import { clsx } from "clsx";
import { FileCheck2, Layers, Upload } from "lucide-react";
import type { ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { API_BASE_URL, api } from "../lib/api";

export function LayoutShell({ children }: { children: ReactNode }) {
  const location = useLocation();
  const healthQuery = useQuery({
    queryKey: ["health"],
    queryFn: api.getHealth,
    refetchInterval: 30000,
    retry: 1
  });

  const health = healthQuery.data;
  const isOk = health?.status === "ok";
  const isDegraded = health?.status === "degraded_llm";

  return (
    <div className="min-h-screen bg-canvas text-ink">
      <header className="sticky top-0 z-30 border-b border-border bg-surface/95 backdrop-blur-sm">
        <div className="mx-auto flex h-16 max-w-[1440px] items-center justify-between gap-4 px-4 sm:px-8">
          <div className="flex items-center gap-6">
            <Link to="/" className="flex items-center gap-2.5 text-ink no-underline">
              <span className="flex h-8 w-8 items-center justify-center rounded-md bg-cobalt text-white">
                <FileCheck2 className="h-4 w-4" />
              </span>
              <span className="text-base font-semibold tracking-tight">
                Document Verifier
              </span>
            </Link>

            <nav className="flex items-center gap-1">
              <Link
                to="/"
                className={clsx(
                  "rounded-md px-3 py-1.5 text-sm font-medium transition-colors",
                  location.pathname === "/"
                    ? "bg-surface-subtle text-ink"
                    : "text-ink-muted hover:text-ink"
                )}
              >
                Documents
              </Link>
              <Link
                to="/upload"
                className={clsx(
                  "inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition-colors",
                  location.pathname === "/upload"
                    ? "bg-surface-subtle text-ink"
                    : "text-ink-muted hover:text-ink"
                )}
              >
                <Upload className="h-3.5 w-3.5" />
                Upload PDF
              </Link>
            </nav>
          </div>

          <div className="flex items-center gap-3 text-xs">
            <a
              href={`${API_BASE_URL}/admin/queues`}
              target="_blank"
              rel="noreferrer"
              className="hidden items-center gap-1.5 rounded-md border border-border px-2.5 py-1.5 font-medium text-ink-muted transition-colors hover:border-border-strong hover:text-ink sm:inline-flex"
            >
              <Layers className="h-3.5 w-3.5" />
              Queues
            </a>

            <div
              className="inline-flex items-center gap-2 rounded-full border border-border bg-canvas px-3 py-1 text-ink-muted"
              title={
                health
                  ? `Postgres: ${health.checks.postgres ? "ok" : "down"}, Redis: ${health.checks.redis ? "ok" : "down"}, MinIO: ${health.checks.minio ? "ok" : "down"}, Ollama (${health.checks.ollama.model}): ${health.checks.ollama.modelLoaded ? "ready" : "unavailable"}`
                  : "Checking stack status"
              }
            >
              <span
                className={clsx(
                  "h-2 w-2 rounded-full",
                  isOk
                    ? "bg-verified"
                    : isDegraded
                      ? "bg-amber"
                      : healthQuery.isError
                        ? "bg-danger"
                        : "bg-ink-subtle"
                )}
              />
              <span className="font-medium">
                {isOk
                  ? `Ollama ${health.checks.ollama.model}`
                  : isDegraded
                    ? "Ollama Offline"
                    : healthQuery.isError
                      ? "API Offline"
                      : "Connecting"}
              </span>
            </div>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-[1440px] px-4 py-8 sm:px-8">{children}</main>
    </div>
  );
}
