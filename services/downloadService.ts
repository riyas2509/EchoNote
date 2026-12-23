import { jsPDF } from "jspdf";
import { zipSync, strToU8 } from "fflate";
import { auth } from "../firebase";
import { apiFetch, getApiBaseUrl } from "../lib/apiClient";

export interface ExportTranscriptSegment {
  speaker: string;
  text: string;
  isBookmarked: boolean;
  startTime?: number;
  endTime?: number;
}

import type { TranscriptExportOptions } from "../types";
export type { TranscriptExportOptions };

const ownedBlobUrls = new Set<string>();
const KNOWN_EXTENSIONS_RE = /\.(mp3|wav|webm|ogg|m4a|mp4|aac|flac|opus|txt|docx|doc|pdf)$/i;
const INVALID_FILENAME_CHARS_RE = /[<>:"/\\|?*\x00-\x1F]/g;
const RTL_SCRIPT_RE = /[\u0590-\u05FF\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
// WinAnsi / Latin-1 range supported by jsPDF standard Helvetica font
const NON_LATIN1_RE = /[^\u0000-\u00FF]/;

export const formatTimestamp = (seconds?: number): string => {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) {
    return "";
  }
  const totalSec = Math.floor(seconds);
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  return [hrs, mins, secs].map((v) => String(v).padStart(2, "0")).join(":");
};

export const formatSegmentTimestampPrefix = (seg: Pick<ExportTranscriptSegment, "startTime" | "endTime">): string => {
  const start = formatTimestamp(seg.startTime);
  const end = formatTimestamp(seg.endTime);
  if (start && end) return `[${start} - ${end}] `;
  if (start) return `[${start}] `;
  return "";
};

export const sanitizeDownloadFileName = (fileName: string, format: string): string => {
  const cleanExt = (format || "txt").trim().replace(/^\.+/, "").toLowerCase() || "txt";
  let base = (fileName || "").trim();

  // Strip a trailing known extension (and handle "<name>.mp3_transcript" patterns)
  base = base.replace(KNOWN_EXTENSIONS_RE, "");
  base = base.replace(/\.(mp3|wav|webm|ogg|m4a|mp4|aac|flac|opus)(?=_transcript$)/i, "");

  base = base
    .replace(INVALID_FILENAME_CHARS_RE, "_")
    .replace(/[\s]+/g, " ")
    .replace(/^[.\s]+|[.\s]+$/g, "");

  if (!base) {
    base = "echonote_export";
  }

  return `${base}.${cleanExt}`;
};

const escapeXml = (str: string): string => {
  // Strip XML 1.0 invalid control characters while preserving tab, LF, CR, and all valid Unicode
  const safe = (str || "").replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "");
  return safe
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
};

const buildXmlRuns = (text: string, bold: boolean, isRtl: boolean): string => {
  const lines = (text || "").split(/\r?\n/);
  const rPrParts: string[] = [];
  if (bold) rPrParts.push("<w:b/>");
  if (isRtl) rPrParts.push("<w:rtl/>");
  const rPr = rPrParts.length > 0 ? `<w:rPr>${rPrParts.join("")}</w:rPr>` : "";

  return lines
    .map((line, idx) => {
      const br = idx > 0 ? "<w:br/>" : "";
      return `${br}<w:r>${rPr}<w:t xml:space="preserve">${escapeXml(line)}</w:t></w:r>`;
    })
    .join("");
};

const buildDocxBytes = (
  segments: ExportTranscriptSegment[],
  options?: TranscriptExportOptions
): Uint8Array => {
  const paragraphs: string[] = [];

  if (options?.languageLabel) {
    const mode = options.isTranslation ? "Translated" : "Original";
    const metaText = `Language: ${options.languageLabel} (${mode})`;
    const isRtlMeta = RTL_SCRIPT_RE.test(metaText);
    const pPr = isRtlMeta ? "<w:pPr><w:bidi/></w:pPr>" : "";
    paragraphs.push(`<w:p>${pPr}${buildXmlRuns(metaText, true, isRtlMeta)}</w:p>`);
  }

  for (const seg of segments) {
    const timePrefix = formatSegmentTimestampPrefix(seg);
    const speakerLabel = `${timePrefix}[${seg.speaker || "Speaker"}]: `;
    const bodyText = seg.text || "";
    const isRtl = RTL_SCRIPT_RE.test(bodyText) || RTL_SCRIPT_RE.test(speakerLabel);
    const pPr = isRtl
      ? "<w:pPr><w:bidi/><w:spacing w:after=\"160\"/></w:pPr>"
      : "<w:pPr><w:spacing w:after=\"160\"/></w:pPr>";

    const speakerRun = buildXmlRuns(speakerLabel, true, isRtl);
    const textRun = buildXmlRuns(bodyText, Boolean(seg.isBookmarked), isRtl);
    paragraphs.push(`<w:p>${pPr}${speakerRun}${textRun}</w:p>`);
  }

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.styles+xml"/>
</Types>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

  const docRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
    <w:rPr>
      <w:sz w:val="22"/>
      <w:szCs w:val="22"/>
    </w:rPr>
  </w:style>
</w:styles>`;

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${paragraphs.join("\n    ")}
    <w:sectPr>
      <w:pgSz w:w="12240" w:h="15840"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
    </w:sectPr>
  </w:body>
</w:document>`;

  return zipSync({
    "[Content_Types].xml": strToU8(contentTypesXml),
    "_rels/.rels": strToU8(rootRelsXml),
    "word/_rels/document.xml.rels": strToU8(docRelsXml),
    "word/styles.xml": strToU8(stylesXml),
    "word/document.xml": strToU8(documentXml),
  });
};

export const revokeOwnedBlobUrl = (url: string, delayMs = 1500): void => {
  if (!url || !ownedBlobUrls.has(url)) return;
  ownedBlobUrls.delete(url);
  setTimeout(() => {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ignore revocation errors
    }
  }, delayMs);
};

export const executeDownload = async (fileName: string, contentUrl: string, format: string) => {
  let fetchedBlobUrl: string | null = null;
  try {
    let finalUrl = contentUrl;

    // For protected backend routes or cross-origin URLs, fetch them with authorization to ensure secure download
    const apiBaseUrl = getApiBaseUrl();
    const isApiRoute =
      contentUrl.includes('/api/recordings/') ||
      contentUrl.startsWith('/') ||
      (Boolean(apiBaseUrl) && contentUrl.startsWith(apiBaseUrl));
    const isExternalCrossOrigin =
      !isApiRoute &&
      contentUrl.startsWith('http') &&
      typeof window !== 'undefined' &&
      !contentUrl.includes(window.location.host);

    if (isApiRoute || isExternalCrossOrigin) {
      try {
        const response = isApiRoute
          ? await apiFetch(contentUrl, { method: 'GET' })
          : await fetch(contentUrl);
        if (!response.ok) {
          let errMsg = `Download request failed: ${response.status} ${response.statusText}`;
          const ct = response.headers?.get?.('content-type') || '';
          if (ct.includes('application/json')) {
            try {
              const errJson = await response.json();
              if (errJson?.message || errJson?.error) {
                errMsg = errJson.message || errJson.error;
              }
            } catch {
              // keep default error message
            }
          }
          throw new Error(errMsg);
        }
        const blob = await response.blob();
        fetchedBlobUrl = URL.createObjectURL(blob);
        finalUrl = fetchedBlobUrl;
      } catch (err) {
        console.error("Failed to fetch asset for download:", err);
        throw err;
      }
    }

    const a = document.createElement('a');
    a.href = finalUrl;
    a.download = sanitizeDownloadFileName(fileName, format);
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  } catch (err) {
    console.error("Download execution failed:", err);
    throw err;
  } finally {
    if (fetchedBlobUrl) {
      setTimeout(() => {
        try {
          URL.revokeObjectURL(fetchedBlobUrl!);
        } catch {
          // Ignore revocation errors
        }
      }, 1500);
    }
    if (ownedBlobUrls.has(contentUrl)) {
      revokeOwnedBlobUrl(contentUrl, 1500);
    }
  }
};

export const generateTranscriptBlob = (
  segments: ExportTranscriptSegment[],
  format: string,
  options?: TranscriptExportOptions
): string => {
  const fmt = (format || "txt").toLowerCase();

  if (fmt === 'pdf') {
    const hasNonLatin1 =
      (options?.languageLabel && NON_LATIN1_RE.test(options.languageLabel)) ||
      segments.some((seg) => NON_LATIN1_RE.test(seg.speaker || "") || NON_LATIN1_RE.test(seg.text || ""));

    if (hasNonLatin1) {
      throw new Error(
        "Client-side PDF generation does not support non-Latin scripts. Use server-side exportTranscriptPdf() instead."
      );
    }

    const doc = new jsPDF();
    let y = 20;
    const pageHeight = doc.internal.pageSize.height;
    const margin = 15;
    const maxWidth = 180;

    if (options?.languageLabel) {
      const mode = options.isTranslation ? "Translated" : "Original";
      doc.setFont("helvetica", "bold");
      doc.text(`Language: ${options.languageLabel} (${mode})`, margin, y);
      y += 10;
    }

    segments.forEach((seg) => {
      const timePrefix = formatSegmentTimestampPrefix(seg);
      const prefix = `${timePrefix}[${seg.speaker || "Speaker"}]: `;
      const fullText = `${prefix}${seg.text || ""}`;

      if (seg.isBookmarked) {
        doc.setFont("helvetica", "bold");
      } else {
        doc.setFont("helvetica", "normal");
      }

      const splitText = doc.splitTextToSize(fullText, maxWidth);

      splitText.forEach((line: string) => {
        if (y > pageHeight - 20) {
          doc.addPage();
          y = 20;
          if (seg.isBookmarked) doc.setFont("helvetica", "bold");
          else doc.setFont("helvetica", "normal");
        }
        doc.text(line, margin, y);
        y += 7;
      });
      y += 3;
    });

    const blob = doc.output('blob');
    const url = URL.createObjectURL(blob);
    ownedBlobUrls.add(url);
    return url;
  } else if (fmt === 'docx') {
    const docxBytes = buildDocxBytes(segments, options);
    const arrayBuffer = docxBytes.buffer.slice(
      docxBytes.byteOffset,
      docxBytes.byteOffset + docxBytes.byteLength
    ) as ArrayBuffer;
    const blob = new Blob([arrayBuffer], {
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });
    const url = URL.createObjectURL(blob);
    ownedBlobUrls.add(url);
    return url;
  } else {
    const lines: string[] = [];
    if (options?.languageLabel) {
      const mode = options.isTranslation ? "Translated" : "Original";
      lines.push(`Language: ${options.languageLabel} (${mode})`);
    }
    for (const seg of segments) {
      const timePrefix = formatSegmentTimestampPrefix(seg);
      const speaker = seg.speaker || "Speaker";
      const line = `${timePrefix}[${speaker}]: ${seg.text || ""}`;
      lines.push(seg.isBookmarked ? `**${line}**` : line);
    }
    const textContent = lines.join('\n\n');
    // Prepend UTF-8 BOM (\uFEFF) for Windows Notepad/Office UTF-8 compatibility; WHATWG TextDecoder/Blob.text() strips it automatically
    const blob = new Blob(['\uFEFF', textContent], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    ownedBlobUrls.add(url);
    return url;
  }
};

export interface ExportTranscriptPdfParams {
  fileName: string;
  recordingId?: string;
  isPersisted?: boolean;
  isAuthenticated?: boolean;
  version?: number;
  segments?: ExportTranscriptSegment[];
  options?: TranscriptExportOptions;
  fetcher?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}

/**
 * Exports a multilingual transcript PDF via the server-side Chromium endpoints:
 * - Persisted recordings: POST /api/recordings/:id/export/pdf (server loads authoritative data)
 * - Current-session unsaved transcripts: POST /api/export/pdf (transient payload only)
 * Requires an authenticated session; never sends unauthenticated requests.
 */
export const exportTranscriptPdf = async (params: ExportTranscriptPdfParams): Promise<void> => {
  const hasAuthenticatedSession =
    params.isAuthenticated !== undefined ? params.isAuthenticated : Boolean(auth?.currentUser);

  if (!hasAuthenticatedSession) {
    throw new Error("Sign in is required to export transcripts as PDF.");
  }

  const fetcher = params.fetcher || apiFetch;
  const usePersisted = Boolean(params.isPersisted && params.recordingId && params.recordingId.trim());

  let response: Response;
  if (usePersisted) {
    const query =
      typeof params.version === 'number' && Number.isInteger(params.version) && params.version > 0
        ? `?version=${encodeURIComponent(params.version)}`
        : '';
    response = await fetcher(
      `/api/recordings/${encodeURIComponent(params.recordingId!.trim())}/export/pdf${query}`,
      { method: "POST" }
    );
  } else {
    const payload: Record<string, unknown> = {
      title: (params.fileName || "Transcript").trim() || "Transcript",
      segments: (params.segments || []).map((seg) => ({
        speaker: seg.speaker || "Speaker",
        text: seg.text || "",
        ...(typeof seg.startTime === "number" ? { startTime: seg.startTime } : {}),
        ...(typeof seg.endTime === "number" ? { endTime: seg.endTime } : {}),
        isBookmarked: Boolean(seg.isBookmarked),
      })),
    };
    if (params.options?.languageLabel) {
      payload.languageLabel = params.options.languageLabel;
      payload.isTranslation = Boolean(params.options.isTranslation);
    }

    response = await fetcher("/api/export/pdf", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  }

  if (!response.ok) {
    const errJson = await response.json().catch(() => ({} as Record<string, any>));
    if (response.status === 401) {
      throw new Error(errJson?.message || "Your session has expired. Please sign in again to export PDFs.");
    }
    throw new Error(errJson?.message || errJson?.error || `PDF export failed (HTTP ${response.status}).`);
  }

  const rawBlob = await response.blob();
  const pdfBlob = rawBlob.type === "application/pdf" ? rawBlob : new Blob([rawBlob], { type: "application/pdf" });
  const blobUrl = URL.createObjectURL(pdfBlob);

  try {
    const a = document.createElement("a");
    a.href = blobUrl;
    a.download = sanitizeDownloadFileName(params.fileName, "pdf");
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  } finally {
    setTimeout(() => {
      try {
        URL.revokeObjectURL(blobUrl);
      } catch {
        // Ignore revocation errors
      }
    }, 1500);
  }
};
