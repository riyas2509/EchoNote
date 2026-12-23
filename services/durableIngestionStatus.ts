import { useEffect, useRef } from 'react';
import type { IngestionJobStatus } from '../types';
import {
  fetchDurableIngestionJobStatus,
  type DurableIngestionJobStatus,
} from './durableUploadClient';

export type DurableStatusDisplayCategory =
  | 'waiting'
  | 'processing'
  | 'retrying'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface DurableStatusPresentation {
  rawStatus: string;
  category: DurableStatusDisplayCategory;
  label: string;
  isTerminal: boolean;
  recordingStatus: 'pending' | 'processing' | 'completed' | 'error';
}

const TERMINAL_STATUSES = new Set<string>(['completed', 'failed', 'cancelled', 'expired']);

export function isTerminalIngestionJobStatus(status: string | null | undefined): boolean {
  if (!status) return false;
  return TERMINAL_STATUSES.has(status);
}

export function mapIngestionJobStatus(
  status: IngestionJobStatus | string | null | undefined,
  errorMessage?: string | null
): DurableStatusPresentation {
  switch (status) {
    case 'queued':
      return {
        rawStatus: 'queued',
        category: 'waiting',
        label: 'Waiting for background transcription...',
        isTerminal: false,
        recordingStatus: 'processing',
      };
    case 'leased':
      return {
        rawStatus: 'leased',
        category: 'processing',
        label: 'Background worker assigned...',
        isTerminal: false,
        recordingStatus: 'processing',
      };
    case 'processing':
      return {
        rawStatus: 'processing',
        category: 'processing',
        label: 'Transcribing audio in background worker...',
        isTerminal: false,
        recordingStatus: 'processing',
      };
    case 'retry_wait':
      return {
        rawStatus: 'retry_wait',
        category: 'retrying',
        label: 'Retrying background transcription...',
        isTerminal: false,
        recordingStatus: 'processing',
      };
    case 'completed':
      return {
        rawStatus: 'completed',
        category: 'completed',
        label: 'Transcription published.',
        isTerminal: true,
        recordingStatus: 'completed',
      };
    case 'failed':
      return {
        rawStatus: 'failed',
        category: 'failed',
        label: errorMessage || 'Background transcription failed.',
        isTerminal: true,
        recordingStatus: 'error',
      };
    case 'cancelled':
      return {
        rawStatus: 'cancelled',
        category: 'cancelled',
        label: errorMessage || 'Background transcription cancelled.',
        isTerminal: true,
        recordingStatus: 'error',
      };
    case 'expired':
      return {
        rawStatus: 'expired',
        category: 'failed',
        label: errorMessage || 'Background transcription job expired.',
        isTerminal: true,
        recordingStatus: 'error',
      };
    default:
      return {
        rawStatus: String(status || 'unknown'),
        category: 'processing',
        label: 'Processing in background...',
        isTerminal: false,
        recordingStatus: 'processing',
      };
  }
}

export interface DurableJobPollerOptions {
  jobIds: string[];
  intervalMs?: number;
  maxDurationMs?: number;
  maxConsecutiveErrors?: number;
  fetchStatus?: (jobId: string) => Promise<DurableIngestionJobStatus>;
  onUpdate: (status: DurableIngestionJobStatus, presentation: DurableStatusPresentation) => void;
  onTimeout?: (jobId: string) => void;
  onError?: (jobId: string, err: unknown) => void;
}

export function startDurableJobPolling(options: DurableJobPollerOptions): () => void {
  const uniqueJobIds = Array.from(
    new Set(options.jobIds.map((id) => (typeof id === 'string' ? id.trim() : '')).filter(Boolean))
  );
  if (uniqueJobIds.length === 0) {
    return () => {};
  }

  const intervalMs = options.intervalMs ?? 5000;
  const maxDurationMs = options.maxDurationMs ?? 15 * 60 * 1000;
  const maxConsecutiveErrors = options.maxConsecutiveErrors ?? 5;
  const fetchStatus = options.fetchStatus ?? ((id: string) => fetchDurableIngestionJobStatus(id));

  let stopped = false;
  let inFlight = false;
  const startedAt = Date.now();
  const activeIds = new Set<string>(uniqueJobIds);
  const consecutiveErrors = new Map<string, number>();

  const tick = async () => {
    if (stopped || inFlight || activeIds.size === 0) return;

    if (Date.now() - startedAt >= maxDurationMs) {
      for (const id of Array.from(activeIds)) {
        activeIds.delete(id);
        options.onTimeout?.(id);
      }
      stopped = true;
      clearInterval(timer);
      return;
    }

    inFlight = true;
    try {
      for (const jobId of Array.from(activeIds)) {
        if (stopped) break;
        try {
          const st = await fetchStatus(jobId);
          consecutiveErrors.set(jobId, 0);
          if (stopped) break;
          const presentation = mapIngestionJobStatus(st.status, st.lastErrorMessage);
          options.onUpdate(st, presentation);
          if (presentation.isTerminal) {
            activeIds.delete(jobId);
          }
        } catch (err) {
          const nextErrCount = (consecutiveErrors.get(jobId) ?? 0) + 1;
          consecutiveErrors.set(jobId, nextErrCount);
          options.onError?.(jobId, err);
          if (nextErrCount >= maxConsecutiveErrors) {
            activeIds.delete(jobId);
          }
        }
      }
      if (activeIds.size === 0) {
        stopped = true;
        clearInterval(timer);
      }
    } finally {
      inFlight = false;
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, intervalMs);

  // Trigger an immediate initial check without waiting a full interval
  void tick();

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

export interface UseDurableJobPollingOptions {
  jobIds: string[];
  enabled?: boolean;
  accountKey?: string | null;
  intervalMs?: number;
  maxDurationMs?: number;
  maxConsecutiveErrors?: number;
  fetchStatus?: (jobId: string) => Promise<DurableIngestionJobStatus>;
  onUpdate: (status: DurableIngestionJobStatus, presentation: DurableStatusPresentation) => void;
  onTimeout?: (jobId: string) => void;
  onError?: (jobId: string, err: unknown) => void;
}

/**
 * React hook that binds durable job polling to stable sorted jobIds + enabled + accountKey.
 * Status updates or callback identity changes do NOT restart the poller.
 */
export function useDurableJobPolling(options: UseDurableJobPollingOptions): void {
  const {
    jobIds,
    enabled = true,
    accountKey = '',
    intervalMs = 5000,
    maxDurationMs = 15 * 60 * 1000,
    maxConsecutiveErrors = 5,
  } = options;

  const onUpdateRef = useRef(options.onUpdate);
  const onTimeoutRef = useRef(options.onTimeout);
  const onErrorRef = useRef(options.onError);
  const fetchStatusRef = useRef(options.fetchStatus);

  onUpdateRef.current = options.onUpdate;
  onTimeoutRef.current = options.onTimeout;
  onErrorRef.current = options.onError;
  fetchStatusRef.current = options.fetchStatus;

  const normalizedIds = Array.from(
    new Set(jobIds.map((id) => (typeof id === 'string' ? id.trim() : '')).filter(Boolean))
  ).sort();
  const jobIdsKey = normalizedIds.join('|');

  useEffect(() => {
    if (!enabled || !jobIdsKey) return;
    const ids = jobIdsKey.split('|').filter(Boolean);
    return startDurableJobPolling({
      jobIds: ids,
      intervalMs,
      maxDurationMs,
      maxConsecutiveErrors,
      fetchStatus: (id) =>
        fetchStatusRef.current ? fetchStatusRef.current(id) : fetchDurableIngestionJobStatus(id),
      onUpdate: (st, presentation) => onUpdateRef.current(st, presentation),
      onTimeout: (id) => onTimeoutRef.current?.(id),
      onError: (id, err) => onErrorRef.current?.(id, err),
    });
  }, [enabled, jobIdsKey, accountKey, intervalMs, maxDurationMs, maxConsecutiveErrors]);
}
