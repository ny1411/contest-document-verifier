import * as mupdf from "mupdf";

export interface ParsedPdfResult {
  parsedText: string;
  pageCount: number;
}

export function extractPdfTextWithMuPdf(buffer: Buffer): ParsedPdfResult {
  if (!buffer || buffer.byteLength === 0) {
    throw new Error("PDF file is empty");
  }

  const header = buffer.subarray(0, 5).toString("ascii");
  if (header !== "%PDF-") {
    throw new Error("Invalid PDF file signature (missing %PDF- header)");
  }

  const doc = mupdf.Document.openDocument(buffer, "application/pdf");
  try {
    const pageCount = doc.countPages();
    if (pageCount <= 0) {
      throw new Error("PDF contains zero pages");
    }

    const pages: string[] = [];
    for (let i = 0; i < pageCount; i++) {
      const page = doc.loadPage(i);
      try {
        const stext = page.toStructuredText("preserve-whitespace");
        try {
          const text = stext.asText().replace(/\r\n/g, "\n").trimEnd();
          pages.push(pageCount > 1 ? `--- Page ${i + 1} ---\n${text}` : text);
        } finally {
          stext.destroy();
        }
      } finally {
        page.destroy();
      }
    }

    const parsedText = pages.join("\n\n").trim();
    if (parsedText.length === 0) {
      throw new Error("PDF contains no extractable text (possibly scanned image-only PDF)");
    }

    return { parsedText, pageCount };
  } finally {
    doc.destroy();
  }
}
