/**
 * EchoNote — Cloud Tasks SDK Client Bridge & Production Factory
 *
 * Phase 2, Step 2.2.4G.2B: Production Queue Factory Boundary Hardening.
 *
 * Implements:
 * 1. CloudTasksSdkClientBridge: Adapts the official @google-cloud/tasks CloudTasksClient
 *    to the repository's CloudTasksClientLike abstraction.
 * 2. createProductionCloudTasksQueueAdapter: Strict production factory constructing the official
 *    new CloudTasksClient() with zero client-injection exposure.
 * 3. createConfigurableCloudTasksQueueAdapter: Separate configurable factory for hermetic unit testing.
 * 4. resolveCanonicalProjectId: Environment-aware project resolution with strict production authorization guards.
 */

import { CloudTasksClient, protos } from '@google-cloud/tasks';
import {
  type CloudTasksClientLike,
  type CloudTasksHttpTaskPayload,
  type CloudTasksQueueConfig,
  CloudTasksAdapterError,
  createCloudTasksIngestionQueueAdapter,
  validateCloudTasksConfig,
} from './cloudTasksQueueAdapter.js';
import type { IngestionQueueAdapter } from './ingestionJobService.js';
import {
  firebaseConfig,
  getFirebaseConfig,
  KNOWN_PRODUCTION_PROJECT,
} from './firebaseAdmin.js';

export interface CloudTasksSdkClientLike {
  createTask(
    request?: protos.google.cloud.tasks.v2.ICreateTaskRequest,
    options?: unknown
  ): Promise<[protos.google.cloud.tasks.v2.ITask, protos.google.cloud.tasks.v2.ICreateTaskRequest | undefined, unknown]>;
  getTask(
    request?: protos.google.cloud.tasks.v2.IGetTaskRequest,
    options?: unknown
  ): Promise<[protos.google.cloud.tasks.v2.ITask, protos.google.cloud.tasks.v2.IGetTaskRequest | undefined, unknown]>;
}

/**
 * Normalizes protobuf bytes (Buffer or Uint8Array) into a standard Base64 string
 * as expected by the existing CloudTasksQueueAdapter payload verification.
 */
export function normalizeProtobufBytesToBase64(
  body: Uint8Array | Buffer | string | null | undefined
): string | undefined {
  if (!body) return undefined;
  if (Buffer.isBuffer(body)) {
    return body.toString('base64');
  }
  if (body instanceof Uint8Array) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString('base64');
  }
  if (typeof body === 'string') {
    // If it is already a base64 string that parses to JSON when decoded, preserve it.
    try {
      const decoded = Buffer.from(body, 'base64').toString('utf8');
      JSON.parse(decoded);
      return body;
    } catch {
      return Buffer.from(body, 'utf8').toString('base64');
    }
  }
  return undefined;
}

/**
 * Converts a Base64-encoded string payload into a Buffer for protobuf transmission.
 */
export function taskBodyToBuffer(body: string): Buffer {
  try {
    const buf = Buffer.from(body, 'base64');
    if (buf.toString('base64') === body.trim()) {
      return buf;
    }
  } catch {
    // Fall back to utf8 buffer if not valid base64
  }
  return Buffer.from(body, 'utf8');
}

/**
 * Production bridge adapting @google-cloud/tasks CloudTasksClient to CloudTasksClientLike.
 */
export class CloudTasksSdkClientBridge implements CloudTasksClientLike {
  constructor(private readonly client: CloudTasksSdkClientLike) {}

  async createTask(request: {
    parent: string;
    task: CloudTasksHttpTaskPayload;
  }): Promise<{ name: string }> {
    const scheduleTime: protos.google.protobuf.ITimestamp | undefined = request.task.scheduleTime
      ? {
          seconds: request.task.scheduleTime.seconds,
          nanos: request.task.scheduleTime.nanos,
        }
      : undefined;

    const dispatchDeadline: protos.google.protobuf.IDuration | undefined = request.task.dispatchDeadline
      ? {
          seconds: request.task.dispatchDeadline.seconds,
          nanos: request.task.dispatchDeadline.nanos,
        }
      : undefined;

    const bodyBuffer = taskBodyToBuffer(request.task.httpRequest.body);

    const sdkRequest: protos.google.cloud.tasks.v2.ICreateTaskRequest = {
      parent: request.parent,
      task: {
        name: request.task.name,
        ...(scheduleTime ? { scheduleTime } : {}),
        ...(dispatchDeadline ? { dispatchDeadline } : {}),
        httpRequest: {
          httpMethod: 'POST',
          url: request.task.httpRequest.url,
          headers: request.task.httpRequest.headers,
          body: bodyBuffer,
          oidcToken: {
            serviceAccountEmail: request.task.httpRequest.oidcToken.serviceAccountEmail,
            audience: request.task.httpRequest.oidcToken.audience,
          },
        },
      },
    };

    const [response] = await this.client.createTask(sdkRequest);
    if (!response || !response.name || typeof response.name !== 'string') {
      throw new CloudTasksAdapterError(
        'INVALID_RESPONSE',
        'Cloud Tasks SDK createTask response did not include a valid task name.',
        false
      );
    }

    return { name: response.name };
  }

  async getTask(request: {
    name: string;
  }): Promise<{
    name: string;
    httpRequest?: { url?: string; body?: string };
  } | null> {
    try {
      const [response] = await this.client.getTask({ name: request.name });
      if (!response || !response.name) {
        return null;
      }

      const bodyBase64 = normalizeProtobufBytesToBase64(response.httpRequest?.body);

      return {
        name: response.name,
        httpRequest: response.httpRequest
          ? {
              url: response.httpRequest.url ?? undefined,
              body: bodyBase64,
            }
          : undefined,
      };
    } catch (err: unknown) {
      const anyErr = err as { code?: number | string; status?: number };
      if (anyErr?.code === 5 || anyErr?.code === 'NOT_FOUND' || anyErr?.status === 404) {
        return null;
      }
      throw err;
    }
  }
}

/**
 * Strictly non-resource production options.
 * Client injection is prohibited at compile-time and runtime.
 */
export interface ProductionCloudTasksAdapterOptions {
  env?: Record<string, string | undefined>;
  logger?: (msg: string) => void;
}

// Compile-time assertion that ProductionCloudTasksAdapterOptions cannot accept client injection
type AssertHasNoClient<T> = 'client' extends keyof T ? never : true;
type _AssertProductionOptionsHasNoClient = AssertHasNoClient<ProductionCloudTasksAdapterOptions>;
const _compileTimeCheck: _AssertProductionOptionsHasNoClient = true;

/**
 * Resolves the canonical project ID with environment-aware fallback and production authorization check.
 *
 * Rules:
 * 1. Explicit CLOUD_TASKS_PROJECT_ID, if provided, must match /^[a-z0-9-]+$/i.
 * 2. If omitted, falls back to environment-aware firebaseConfig.projectId.
 * 3. Never falls back unconditionally to KNOWN_PRODUCTION_PROJECT.
 * 4. If the resolved project ID targets KNOWN_PRODUCTION_PROJECT, both NODE_ENV === 'production'
 *    and ALLOW_PRODUCTION_RESOURCES === 'true' are strictly required in the process environment.
 */
export function resolveCanonicalProjectId(
  env: Record<string, string | undefined> = process.env
): string {
  const explicit = env.CLOUD_TASKS_PROJECT_ID;
  let resolvedProject: string;

  if (explicit !== undefined) {
    const trimmed = explicit.trim();
    if (!trimmed || !/^[a-z0-9-]+$/i.test(trimmed)) {
      throw new CloudTasksAdapterError(
        'INVALID_CONFIG',
        'Valid Cloud Tasks projectId is required when explicitly configured.',
        false
      );
    }
    resolvedProject = trimmed;
  } else {
    // Canonical fallback from environment-aware firebaseConfig
    let canonical: string | undefined;
    try {
      canonical = getFirebaseConfig().projectId?.trim();
    } catch {
      canonical = firebaseConfig?.projectId?.trim();
    }

    if (!canonical || !/^[a-z0-9-]+$/i.test(canonical)) {
      throw new CloudTasksAdapterError(
        'INVALID_CONFIG',
        'Could not resolve a valid canonical Cloud Tasks projectId.',
        false
      );
    }
    resolvedProject = canonical;
  }

  // Guard: If the resolved project ID targets the known production project,
  // require both NODE_ENV === "production" AND ALLOW_PRODUCTION_RESOURCES === "true".
  if (resolvedProject === KNOWN_PRODUCTION_PROJECT) {
    const isCallerProd = (env.NODE_ENV ?? process.env.NODE_ENV)?.trim() === 'production';
    const isCallerAllowed = (env.ALLOW_PRODUCTION_RESOURCES ?? process.env.ALLOW_PRODUCTION_RESOURCES)?.trim() === 'true';
    const isRealProcessProd = process.env.NODE_ENV?.trim() === 'production';
    const isRealProcessAllowed = process.env.ALLOW_PRODUCTION_RESOURCES?.trim() === 'true';

    // Verify both: caller env AND real process environment cannot be bypassed
    if (!isCallerProd || !isCallerAllowed || !isRealProcessProd || !isRealProcessAllowed) {
      throw new CloudTasksAdapterError(
        'UNAUTHORIZED_PRODUCTION_RESOURCE',
        `Unauthorized selection of production Cloud Tasks project '${KNOWN_PRODUCTION_PROJECT}' is prohibited in non-production environments (NODE_ENV='${process.env.NODE_ENV || 'unspecified'}'). Explicit production mode with ALLOW_PRODUCTION_RESOURCES=true is required.`,
        false
      );
    }
  }

  return resolvedProject;
}

/**
 * Resolves CloudTasksQueueConfig from environment variables and canonical defaults.
 * Returns null if the required queue configuration is absent (indicating disabled queue).
 * Fails closed if configuration is explicitly supplied but invalid.
 */
export function resolveProductionCloudTasksConfig(
  env: Record<string, string | undefined> = process.env
): CloudTasksQueueConfig | null {
  const location = env.CLOUD_TASKS_LOCATION?.trim();
  const queueName = env.CLOUD_TASKS_QUEUE_NAME?.trim();
  const workerUrl = (env.CLOUD_TASKS_WORKER_URL ?? env.INGESTION_WORKER_URL)?.trim();
  const serviceAccountEmail = (
    env.CLOUD_TASKS_SERVICE_ACCOUNT_EMAIL ??
    env.INGESTION_WORKER_SERVICE_ACCOUNT_EMAIL?.split(',')[0]
  )?.trim();
  const audience = (
    env.CLOUD_TASKS_OIDC_AUDIENCE ??
    env.INGESTION_WORKER_OIDC_AUDIENCE
  )?.trim();
  const rawDispatchDeadline = env.CLOUD_TASKS_DISPATCH_DEADLINE_SECONDS?.trim();
  let dispatchDeadlineSeconds: number | undefined;
  if (rawDispatchDeadline) {
    if (!/^\d+$/.test(rawDispatchDeadline)) {
      throw new CloudTasksAdapterError(
        'INVALID_CONFIG',
        'CLOUD_TASKS_DISPATCH_DEADLINE_SECONDS must be a positive integer.',
        false
      );
    }
    dispatchDeadlineSeconds = Number(rawDispatchDeadline);
  }

  // If none of the queue coordinates are configured, return null (disabled/unconfigured)
  if (!location && !queueName && !workerUrl && !serviceAccountEmail) {
    return null;
  }

  // Hardened environment-aware project resolution
  const projectId = resolveCanonicalProjectId(env);

  const config: CloudTasksQueueConfig = {
    projectId,
    location: location ?? '',
    queueName: queueName ?? '',
    workerUrl: workerUrl ?? '',
    serviceAccountEmail: serviceAccountEmail ?? '',
    ...(audience ? { audience } : {}),
    ...(dispatchDeadlineSeconds !== undefined ? { dispatchDeadlineSeconds } : {}),
  };

  validateCloudTasksConfig(config);
  return config;
}

/**
 * Constructs the production Cloud Tasks queue adapter using canonical configuration.
 * Unconditionally constructs the official CloudTasksClient().
 * Returns null if queue configuration is absent.
 * Fails closed if configuration is invalid.
 * Performs zero network calls during construction.
 */
export function createProductionCloudTasksQueueAdapter(
  options?: ProductionCloudTasksAdapterOptions
): IngestionQueueAdapter | null {
  const env = options?.env ?? process.env;
  const logger = options?.logger ?? console.log;

  const config = resolveProductionCloudTasksConfig(env);
  if (!config) {
    logger('[CloudTasks] Ingestion queue adapter is unconfigured or disabled.');
    return null;
  }

  // Unconditionally constructs the official SDK client in production
  const sdkClient = new CloudTasksClient();
  const bridge = new CloudTasksSdkClientBridge(sdkClient);

  return createCloudTasksIngestionQueueAdapter({
    config,
    client: bridge,
  });
}

/**
 * Resolves dedicated CloudTasksQueueConfig for Monitored Source Sync tasks.
 * Uses MONITORED_SOURCE_WORKER_URL and MONITORED_SOURCE_WORKER_OIDC_AUDIENCE
 * without silently reusing ingestion worker URL or audience.
 * Returns null if monitored-source queue coordinates are completely absent.
 * Fails closed if partially configured or invalid.
 */
export function resolveMonitoredSourceCloudTasksConfig(
  env: Record<string, string | undefined> = process.env
): CloudTasksQueueConfig | null {
  const location = env.CLOUD_TASKS_LOCATION?.trim();
  const queueName = (env.MONITORED_SOURCE_QUEUE_NAME ?? env.CLOUD_TASKS_QUEUE_NAME)?.trim();
  const workerUrl = env.MONITORED_SOURCE_WORKER_URL?.trim();
  const serviceAccountEmail = (
    env.MONITORED_SOURCE_SERVICE_ACCOUNT_EMAIL ??
    env.CLOUD_TASKS_SERVICE_ACCOUNT_EMAIL
  )?.trim();
  const audience = (
    env.MONITORED_SOURCE_WORKER_OIDC_AUDIENCE ??
    env.MONITORED_SOURCE_WORKER_URL
  )?.trim();
  const rawDispatchDeadline = env.CLOUD_TASKS_DISPATCH_DEADLINE_SECONDS?.trim();
  let dispatchDeadlineSeconds: number | undefined;
  if (rawDispatchDeadline) {
    if (!/^\d+$/.test(rawDispatchDeadline)) {
      throw new CloudTasksAdapterError(
        'INVALID_CONFIG',
        'CLOUD_TASKS_DISPATCH_DEADLINE_SECONDS must be a positive integer.',
        false
      );
    }
    dispatchDeadlineSeconds = Number(rawDispatchDeadline);
  }

  if (!location && !queueName && !workerUrl && !serviceAccountEmail) {
    return null;
  }

  if (!workerUrl) {
    throw new CloudTasksAdapterError(
      'INVALID_CONFIG',
      'MONITORED_SOURCE_WORKER_URL is required for monitored-source Cloud Tasks dispatch.',
      false
    );
  }

  const projectId = resolveCanonicalProjectId(env);

  const config: CloudTasksQueueConfig = {
    projectId,
    location: location ?? '',
    queueName: queueName ?? '',
    workerUrl,
    serviceAccountEmail: serviceAccountEmail ?? '',
    ...(audience ? { audience } : {}),
    ...(dispatchDeadlineSeconds !== undefined ? { dispatchDeadlineSeconds } : {}),
  };

  validateCloudTasksConfig(config);
  return config;
}

/**
 * Constructs the production Cloud Tasks client bridge + config for Monitored Source Sync.
 * Returns null if monitored-source queue configuration is absent.
 * Fails closed if configuration is invalid.
 */
export function createProductionMonitoredSourceCloudTasksClient(
  options?: ProductionCloudTasksAdapterOptions
): { config: CloudTasksQueueConfig; client: CloudTasksSdkClientBridge } | null {
  const env = options?.env ?? process.env;
  const logger = options?.logger ?? console.log;

  const config = resolveMonitoredSourceCloudTasksConfig(env);
  if (!config) {
    logger('[CloudTasks] Monitored-source dispatch queue is unconfigured or disabled.');
    return null;
  }

  const sdkClient = new CloudTasksClient();
  const client = new CloudTasksSdkClientBridge(sdkClient);
  return { config, client };
}

export interface ConfigurableCloudTasksAdapterOptions {
  config: CloudTasksQueueConfig;
  client: CloudTasksSdkClientLike;
}

/**
 * Lower-level configurable factory used by hermetic unit tests.
 * Constructs the queue adapter with injected test doubles.
 * Never used by production server wiring.
 */
export function createConfigurableCloudTasksQueueAdapter(
  options: ConfigurableCloudTasksAdapterOptions
): IngestionQueueAdapter {
  const { config, client } = options;
  validateCloudTasksConfig(config);
  const bridge = new CloudTasksSdkClientBridge(client);
  return createCloudTasksIngestionQueueAdapter({
    config,
    client: bridge,
  });
}
