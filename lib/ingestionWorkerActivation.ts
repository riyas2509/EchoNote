/**
 * EchoNote — Ingestion Worker Activation
 *
 * Phase 2, Step 2.2.4F.3D: Worker activation helper extracted from server.ts.
 *
 * Provides the activation resolution logic for the transcription ingestion worker.
 * Binds the worker activation gate to ENABLE_INGESTION_WORKER === "true".
 * Keeps the worker disabled by default (processor: null).
 * In production, safely resolves createProductionTranscriptionProcessor().
 * Catches construction failures without throwing, logging sanitized error messages.
 */

import { createProductionTranscriptionProcessor } from "./ingestionProcessorFactory.js";
import type { IngestionProcessor } from "./ingestionWorkerRoutes.js";
import { sanitizeErrorMessage } from "./geminiTranscriptionService.js";

export interface IngestionWorkerActivationResult {
  enabled: boolean;
  processor: IngestionProcessor | null;
  status: 'disabled_by_config' | 'processor_ready' | 'processor_construction_failed';
  errorMessage?: string;
}

/**
 * Resolves the ingestion worker processor guarded by the ENABLE_INGESTION_WORKER opt-in gate.
 * Only the exact string "true" enables activation.
 * When disabled or upon construction error, returns processor: null without crashing the server.
 */
export function resolveIngestionWorkerProcessor(options?: {
  envVal?: string;
  processorFactory?: () => IngestionProcessor;
  logger?: (msg: string) => void;
}): IngestionWorkerActivationResult {
  const envVal = options?.envVal !== undefined ? options.envVal : process.env.ENABLE_INGESTION_WORKER;
  const logger = options?.logger ?? console.log;

  // Strict check: Only exact string "true" enables activation
  if (envVal !== "true") {
    logger("[IngestionWorker] Worker disabled by configuration (ENABLE_INGESTION_WORKER !== 'true').");
    return {
      enabled: false,
      processor: null,
      status: 'disabled_by_config',
    };
  }

  const factory = options?.processorFactory ?? createProductionTranscriptionProcessor;
  try {
    const processor = factory();
    if (typeof processor?.isReady === 'function' && !processor.isReady()) {
      logger("[IngestionWorker] Worker processor readiness check failed and worker remains unavailable.");
      return {
        enabled: true,
        processor: null,
        status: 'processor_construction_failed',
        errorMessage: 'Processor readiness check failed.',
      };
    }
    logger("[IngestionWorker] Worker processor successfully constructed.");
    return {
      enabled: true,
      processor,
      status: 'processor_ready',
    };
  } catch (err: unknown) {
    const rawError = err instanceof Error ? err.message : String(err);
    const sanitized = sanitizeErrorMessage(rawError);
    logger(`[IngestionWorker] Worker processor construction failed and worker remains unavailable: ${sanitized}`);
    return {
      enabled: true,
      processor: null,
      status: 'processor_construction_failed',
      errorMessage: sanitized,
    };
  }
}

