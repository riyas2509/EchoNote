import type { IngestionJobStatus } from '../types';

export function isDurableUploadIngestionEnabled(overrideVal?: string): boolean {
  if (overrideVal !== undefined) {
    return overrideVal === 'true';
  }
  try {
    return (import.meta as any)?.env?.VITE_ENABLE_DURABLE_UPLOAD_INGESTION === 'true';
  } catch {
    return false;
  }
}

export async function computeFileSha256Hex(input: Blob | ArrayBuffer | Uint8Array): Promise<string> {
  let bytes: ArrayBuffer;
  if (input instanceof ArrayBuffer) {
    bytes = input;
  } else if (input instanceof Uint8Array) {
    bytes = input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength) as ArrayBuffer;
  } else {
    bytes = await input.arrayBuffer();
  }
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  const view = new Uint8Array(digest);
  return Array.from(view)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export interface DurableUploadResult {
  sessionId: string;
  recordingId: string;
  recordingStatus?: 'pending' | 'processing' | 'completed' | 'error' | 'draft';
  state: string;
  deduplicated: boolean;
  idempotentReplay: boolean;
  jobId: string | null;
  jobStatus: string;
  dispatchStatus?: string;
  taskEnqueued: boolean;
  audioUrl?: string;
}

export class DurableUploadClientError extends Error {
  readonly stage: 'initiate' | 'upload' | 'finalize';
  readonly sessionId?: string;
  readonly idempotencyKey?: string;
  readonly retryable: boolean;
  readonly status?: number;
  readonly code?: string;

  constructor(params: {
    message: string;
    stage: 'initiate' | 'upload' | 'finalize';
    sessionId?: string;
    idempotencyKey?: string;
    retryable?: boolean;
    status?: number;
    code?: string;
  }) {
    super(params.message);
    this.name = 'DurableUploadClientError';
    this.stage = params.stage;
    this.sessionId = params.sessionId;
    this.idempotencyKey = params.idempotencyKey;
    this.retryable = params.retryable ?? false;
    this.status = params.status;
    this.code = params.code;
  }
}

export async function uploadBlobToResumableUrl(params: {
  uploadUrl: string;
  file: Blob;
  contentType: string;
  onProgress?: (percent: number) => void;
}): Promise<void> {
  const { uploadUrl, file, contentType, onProgress } = params;

  if (typeof XMLHttpRequest !== 'undefined') {
    await new Promise<void>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', uploadUrl, true);
      xhr.setRequestHeader('Content-Type', contentType);
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && ev.total > 0 && onProgress) {
          onProgress(Math.min(100, Math.round((ev.loaded / ev.total) * 100)));
        }
      };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          onProgress?.(100);
          resolve();
        } else {
          reject(new Error(`Storage upload failed with HTTP ${xhr.status}.`));
        }
      };
      xhr.onerror = () => {
        reject(new Error('Network error while uploading audio to storage.'));
      };
      xhr.send(file);
    });
    return;
  }

  const resp = await fetch(uploadUrl, {
    method: 'PUT',
    headers: { 'Content-Type': contentType },
    body: file,
  });
  if (!resp.ok) {
    throw new Error(`Storage upload failed with HTTP ${resp.status}.`);
  }
  onProgress?.(100);
}

export async function uploadAndEnqueueDurableIngestion(params: {
  file: Blob;
  fileName: string;
  mimeType: string;
  sha256?: string;
  projectId?: string | null;
  idempotencyKey?: string;
  existingSessionId?: string;
  skipIngestionJob?: boolean;
  onProgress?: (percent: number) => void;
  onStageChange?: (stage: 'hashing' | 'initiating' | 'uploading' | 'finalizing') => void;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  uploadImpl?: (args: {
    uploadUrl: string;
    file: Blob;
    contentType: string;
    onProgress?: (percent: number) => void;
  }) => Promise<void>;
}): Promise<DurableUploadResult> {
  const fetchFn = params.fetchImpl ?? (await import('../lib/apiClient')).apiFetch;
  const uploadFn = params.uploadImpl ?? uploadBlobToResumableUrl;

  let sessionId = params.existingSessionId;
  let idempotencyKey = params.idempotencyKey;

  if (!sessionId) {
    params.onStageChange?.('hashing');
    const sha256 = params.sha256 ?? (await computeFileSha256Hex(params.file));
    idempotencyKey =
      idempotencyKey ??
      `upl_${sha256.slice(0, 24)}_${params.file.size}_${params.projectId || 'personal'}`;

    params.onStageChange?.('initiating');
    const initResp = await fetchFn('/api/uploads/resumable/initiate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileName: params.fileName,
        mimeType: params.mimeType,
        fileSize: params.file.size,
        sha256,
        projectId: params.projectId ?? null,
        idempotencyKey,
        ...(params.skipIngestionJob ? { skipIngestionJob: true } : {}),
      }),
    });

    const initData = (await initResp.json().catch(() => ({}))) as any;
    if (!initResp.ok) {
      throw new DurableUploadClientError({
        message: initData?.message || initData?.error || 'Failed to initiate upload session.',
        stage: 'initiate',
        idempotencyKey,
        retryable: initResp.status >= 500 || initResp.status === 429,
        status: initResp.status,
        code: initData?.code || initData?.error,
      });
    }

    sessionId = initData.sessionId as string;

    if (initData.state === 'initiated' || initData.state === 'uploading') {
      params.onStageChange?.('uploading');
      try {
        await uploadFn({
          uploadUrl: initData.uploadUrl,
          file: params.file,
          contentType: initData.expectedMimeType || params.mimeType,
          onProgress: params.onProgress,
        });
      } catch (err: any) {
        throw new DurableUploadClientError({
          message: err?.message || 'Failed to upload audio bytes.',
          stage: 'upload',
          sessionId,
          idempotencyKey,
          retryable: true,
        });
      }
    }
  }

  params.onStageChange?.('finalizing');
  const finResp = await fetchFn('/api/uploads/resumable/finalize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId,
      ...(params.skipIngestionJob ? { skipIngestionJob: true } : {}),
    }),
  });
  const finData = (await finResp.json().catch(() => ({}))) as any;
  if (!finResp.ok) {
    throw new DurableUploadClientError({
      message: finData?.message || finData?.error || 'Failed to finalize upload session.',
      stage: 'finalize',
      sessionId,
      idempotencyKey,
      retryable: Boolean(finData?.retryable) || finResp.status >= 500,
      status: finResp.status,
      code: finData?.code || finData?.error,
    });
  }

  return finData as DurableUploadResult;
}

/**
 * Uploads an already-synthesized or pre-transcribed recording audio Blob through
 * the server-mediated durable upload session contract without enqueueing a
 * transcription ingestion job.
 */
export async function uploadDurableAudioOnly(params: {
  file: Blob;
  fileName: string;
  mimeType: string;
  sha256?: string;
  projectId?: string | null;
  idempotencyKey?: string;
  existingSessionId?: string;
  onProgress?: (percent: number) => void;
  onStageChange?: (stage: 'hashing' | 'initiating' | 'uploading' | 'finalizing') => void;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  uploadImpl?: (args: {
    uploadUrl: string;
    file: Blob;
    contentType: string;
    onProgress?: (percent: number) => void;
  }) => Promise<void>;
}): Promise<DurableUploadResult> {
  return uploadAndEnqueueDurableIngestion({
    ...params,
    skipIngestionJob: true,
  });
}

export interface DurableIngestionJobStatus {
  jobId: string;
  recordingId: string;
  status: IngestionJobStatus;
  dispatchStatus: string;
  attemptCount: number;
  publishedTranscriptVersion: number | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  updatedAt: string;
}

export async function fetchDurableIngestionJobStatus(
  jobId: string,
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>
): Promise<DurableIngestionJobStatus> {
  const fetchFn = fetchImpl ?? (await import('../lib/apiClient')).apiFetch;
  const resp = await fetchFn(
    `/api/uploads/resumable/jobs/${encodeURIComponent(jobId)}`,
    { method: 'GET' }
  );
  const data = (await resp.json().catch(() => ({}))) as any;
  if (!resp.ok) {
    throw new Error(data?.message || data?.error || `Failed to fetch job status (${resp.status}).`);
  }
  return data as DurableIngestionJobStatus;
}
