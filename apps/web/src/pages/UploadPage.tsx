import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { clsx } from "clsx";
import { ArrowLeft, FileUp, UploadCloud } from "lucide-react";
import { useState, type DragEvent, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api, formatBytes, formatDocType, formatFieldLabel, type DocumentType } from "../lib/api";

export function UploadPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const schemaQuery = useQuery({
    queryKey: ["schema-fields"],
    queryFn: api.getSchemaFields
  });

  const [docType, setDocType] = useState<DocumentType>("invoice");
  const [title, setTitle] = useState("");
  const [customId, setCustomId] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [dragging, setDragging] = useState(false);

  const uploadMutation = useMutation({
    mutationFn: api.uploadDocument,
    onSuccess: async (data) => {
      await queryClient.invalidateQueries({ queryKey: ["documents"] });
      navigate(`/documents/${encodeURIComponent(data.id)}`);
    }
  });

  const handleDrop = (e: DragEvent<HTMLLabelElement>) => {
    e.preventDefault();
    setDragging(false);
    const dropped = e.dataTransfer.files[0];
    if (dropped) {
      setFile(dropped);
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!file) return;
    uploadMutation.mutate({
      file,
      type: docType,
      title: title || undefined,
      id: customId || undefined
    });
  };

  const schemaFields = schemaQuery.data;
  const activeFieldList = schemaFields?.[docType] ?? [];

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <div>
        <Link
          to="/"
          className="inline-flex items-center gap-1.5 text-sm font-medium text-ink-muted hover:text-ink"
        >
          <ArrowLeft className="h-4 w-4" />
          Back to documents
        </Link>
        <h1 className="mt-3 text-2xl font-semibold tracking-tight text-ink">
          Upload New Document
        </h1>
        <p className="mt-1 text-sm text-ink-muted">
          Uploads save directly to object storage and return immediately while parsing and LLM extraction run asynchronously.
        </p>
      </div>

      <form
        onSubmit={handleSubmit}
        className="space-y-6 rounded-lg border border-border bg-surface p-6"
      >
        <div>
          <label className="block text-sm font-medium text-ink">Document Type</label>
          <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-3">
            {(["invoice", "lease", "market_report"] as DocumentType[]).map((type) => (
              <button
                key={type}
                type="button"
                onClick={() => setDocType(type)}
                className={clsx(
                  "rounded-md border p-3 text-left transition-colors",
                  docType === type
                    ? "border-cobalt bg-cobalt-soft text-cobalt"
                    : "border-border bg-canvas text-ink hover:border-border-strong"
                )}
              >
                <div className="text-sm font-semibold">{formatDocType(type)}</div>
                <div className="mt-0.5 text-xs text-ink-muted">
                  {schemaFields ? `${schemaFields[type].length} target fields` : "Loading schema"}
                </div>
              </button>
            ))}
          </div>

          {activeFieldList.length > 0 && (
            <div className="mt-3 rounded-md border border-border bg-canvas px-3.5 py-2.5">
              <div className="text-xs font-medium text-ink-muted">
                Fields extracted for {formatDocType(docType)}:
              </div>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {activeFieldList.map((f) => (
                  <span
                    key={f.field}
                    className="rounded border border-border bg-surface px-2 py-0.5 text-xs text-ink"
                  >
                    {formatFieldLabel(f.field)}
                    <span className="ml-1 font-mono text-[10px] text-ink-subtle">
                      {f.type}
                    </span>
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="doc-title" className="block text-sm font-medium text-ink">
              Title <span className="text-ink-subtle">(optional)</span>
            </label>
            <input
              id="doc-title"
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g. Invoice — Meridian Office Supplies"
              className="mt-1.5 w-full rounded-md border border-border bg-surface px-3 py-2 text-sm text-ink placeholder:text-ink-subtle focus:border-cobalt focus:outline-none"
            />
          </div>

          <div>
            <label htmlFor="doc-id" className="block text-sm font-medium text-ink">
              Document ID <span className="text-ink-subtle">(optional)</span>
            </label>
            <input
              id="doc-id"
              type="text"
              value={customId}
              onChange={(e) => setCustomId(e.target.value)}
              placeholder="Auto-generated if blank"
              className="mt-1.5 w-full rounded-md border border-border bg-surface px-3 py-2 font-mono text-sm text-ink placeholder:font-sans placeholder:text-ink-subtle focus:border-cobalt focus:outline-none"
            />
          </div>
        </div>

        <div>
          <label className="block text-sm font-medium text-ink">PDF File</label>
          <label
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={handleDrop}
            className={clsx(
              "mt-2 flex cursor-pointer flex-col items-center justify-center rounded-lg border-2 border-dashed px-6 py-10 text-center transition-colors",
              dragging
                ? "border-cobalt bg-cobalt-soft"
                : "border-border-strong bg-canvas hover:border-cobalt"
            )}
          >
            <UploadCloud className="h-8 w-8 text-cobalt" />
            {file ? (
              <div className="mt-3 space-y-1">
                <div className="text-sm font-semibold text-ink">{file.name}</div>
                <div className="text-xs text-ink-muted tabular-nums">
                  {formatBytes(file.size)} — Click or drop another PDF to replace
                </div>
              </div>
            ) : (
              <div className="mt-3 space-y-1">
                <div className="text-sm font-medium text-ink">
                  Drop a PDF here, or click to select
                </div>
                <div className="text-xs text-ink-muted">
                  PDF documents up to 25 MB
                </div>
              </div>
            )}
            <input
              type="file"
              accept="application/pdf,.pdf"
              className="hidden"
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            />
          </label>
        </div>

        {uploadMutation.isError && (
          <div className="rounded-md border border-danger-border bg-danger-soft px-3.5 py-2.5 text-sm text-danger">
            {uploadMutation.error.message}
          </div>
        )}

        <div className="flex items-center justify-end gap-3 pt-2">
          <Link
            to="/"
            className="rounded-md border border-border px-4 py-2 text-sm font-medium text-ink-muted hover:text-ink"
          >
            Cancel
          </Link>
          <button
            type="submit"
            disabled={!file || uploadMutation.isPending}
            className="inline-flex items-center gap-2 rounded-md bg-cobalt px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-cobalt/90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <FileUp className="h-4 w-4" />
            {uploadMutation.isPending ? "Uploading..." : "Upload & Queue Extraction"}
          </button>
        </div>
      </form>
    </div>
  );
}
