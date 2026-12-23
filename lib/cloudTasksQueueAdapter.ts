import type {
  EnqueueIngestionTaskParams,
  EnqueueIngestionTaskResult,
  IngestionQueueAdapter,
} from './ingestionJobService';

export const MIN_CLOUD_TASKS_DISPATCH_DEADLINE_SECONDS = 15;
export const MAX_CLOUD_TASKS_DISPATCH_DEADLINE_SECONDS = 1800;
export const DEFAULT_CLOUD_TASKS_DISPATCH_DEADLINE_SECONDS = 960;

export interface CloudTasksQueueConfig {
  projectId: string;
  location: string;
  queueName: string;
  workerUrl: string;
  serviceAccountEmail: string;
  audience?: string;
  dispatchDeadlineSeconds?: number;
}

export interface CloudTasksHttpTaskPayload {
  name: string;
  scheduleTime?: { seconds: number; nanos: number };
  dispatchDeadline?: { seconds: number; nanos: number };
  httpRequest: {
    httpMethod: 'POST';
    url: string;
    headers: Record<string, string>;
    body: string;
    oidcToken: {
      serviceAccountEmail: string;
      audience: string;
    };
  };
}

export interface CloudTasksClientLike {
  createTask(request: {
    parent: string;
    task: CloudTasksHttpTaskPayload;
  }): Promise<{ name: string }>;
  getTask?(request: {
    name: string;
  }): Promise<{
    name: string;
    httpRequest?: { url?: string; body?: string };
  } | null>;
}

export class CloudTasksAdapterError extends Error {
  readonly code: string;
  readonly transient: boolean;

  constructor(code: string, message: string, transient: boolean) {
    super(message);
    this.name = 'CloudTasksAdapterError';
    this.code = code;
    this.transient = transient;
  }
}

export function validateCloudTasksConfig(config: CloudTasksQueueConfig): void {
  if (!config || typeof config !== 'object') {
    throw new CloudTasksAdapterError('INVALID_CONFIG', 'Cloud Tasks configuration is required.', false);
  }
  if (!config.projectId || !/^[a-z0-9-]+$/i.test(config.projectId.trim())) {
    throw new CloudTasksAdapterError('INVALID_CONFIG', 'Valid Cloud Tasks projectId is required.', false);
  }
  if (!config.location || !/^[a-z0-9-]+$/i.test(config.location.trim())) {
    throw new CloudTasksAdapterError('INVALID_CONFIG', 'Valid Cloud Tasks location is required.', false);
  }
  if (!config.queueName || !/^[a-zA-Z0-9_-]+$/.test(config.queueName.trim())) {
    throw new CloudTasksAdapterError('INVALID_CONFIG', 'Valid Cloud Tasks queueName is required.', false);
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(config.workerUrl);
  } catch {
    throw new CloudTasksAdapterError('INVALID_CONFIG', 'Cloud Tasks workerUrl must be a valid URL.', false);
  }
  if (parsedUrl.protocol !== 'https:') {
    throw new CloudTasksAdapterError(
      'INSECURE_WORKER_URL',
      'Cloud Tasks workerUrl must use HTTPS for OIDC-authenticated dispatch.',
      false
    );
  }
  if (
    !config.serviceAccountEmail ||
    !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(config.serviceAccountEmail.trim())
  ) {
    throw new CloudTasksAdapterError(
      'INVALID_CONFIG',
      'Valid Cloud Tasks OIDC serviceAccountEmail is required.',
      false
    );
  }
  if (config.dispatchDeadlineSeconds !== undefined) {
    if (
      typeof config.dispatchDeadlineSeconds !== 'number' ||
      !Number.isInteger(config.dispatchDeadlineSeconds) ||
      config.dispatchDeadlineSeconds < MIN_CLOUD_TASKS_DISPATCH_DEADLINE_SECONDS ||
      config.dispatchDeadlineSeconds > MAX_CLOUD_TASKS_DISPATCH_DEADLINE_SECONDS
    ) {
      throw new CloudTasksAdapterError(
        'INVALID_CONFIG',
        `Cloud Tasks dispatchDeadlineSeconds must be an integer between ${MIN_CLOUD_TASKS_DISPATCH_DEADLINE_SECONDS} and ${MAX_CLOUD_TASKS_DISPATCH_DEADLINE_SECONDS}.`,
        false
      );
    }
  }
}

export function buildCloudTasksParent(config: CloudTasksQueueConfig): string {
  return `projects/${config.projectId.trim()}/locations/${config.location.trim()}/queues/${config.queueName.trim()}`;
}

export function buildCloudTasksTaskName(config: CloudTasksQueueConfig, taskId: string): string {
  const cleanTaskId = taskId.trim();
  if (!cleanTaskId || !/^[a-zA-Z0-9_-]+$/.test(cleanTaskId)) {
    throw new CloudTasksAdapterError(
      'INVALID_TASK_ID',
      'Cloud Tasks taskId must be a non-empty alphanumeric/underscore/hyphen identifier.',
      false
    );
  }
  return `${buildCloudTasksParent(config)}/tasks/${cleanTaskId}`;
}

export function isCloudTasksAlreadyExistsError(err: any): boolean {
  const code = err?.code;
  const status = err?.status ?? err?.statusCode;
  const msg = String(err?.message ?? '').toUpperCase();
  return code === 6 || code === 'ALREADY_EXISTS' || status === 409 || msg.includes('ALREADY_EXISTS');
}

export function classifyCloudTasksError(err: any): {
  code: string;
  transient: boolean;
  message: string;
} {
  const rawCode = err?.code;
  const status = err?.status ?? err?.statusCode;
  const msg = err?.message ? String(err.message) : 'Cloud Tasks request failed.';

  // gRPC transient codes: 4=DEADLINE_EXCEEDED, 8=RESOURCE_EXHAUSTED, 10=ABORTED, 14=UNAVAILABLE, 13=INTERNAL
  if (
    rawCode === 4 ||
    rawCode === 8 ||
    rawCode === 10 ||
    rawCode === 13 ||
    rawCode === 14 ||
    rawCode === 'UNAVAILABLE' ||
    rawCode === 'DEADLINE_EXCEEDED' ||
    rawCode === 'RESOURCE_EXHAUSTED' ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504
  ) {
    return { code: String(rawCode ?? status ?? 'TRANSIENT_ERROR'), transient: true, message: msg };
  }

  // gRPC permanent codes: 3=INVALID_ARGUMENT, 5=NOT_FOUND, 7=PERMISSION_DENIED, 16=UNAUTHENTICATED
  return {
    code: String(rawCode ?? status ?? 'PERMANENT_ERROR'),
    transient: false,
    message: msg,
  };
}

export function createCloudTasksIngestionQueueAdapter(params: {
  config: CloudTasksQueueConfig;
  client: CloudTasksClientLike;
}): IngestionQueueAdapter {
  const { config, client } = params;
  validateCloudTasksConfig(config);

  const parent = buildCloudTasksParent(config);
  const audience = (config.audience ?? config.workerUrl).trim();
  const dispatchDeadlineSeconds =
    config.dispatchDeadlineSeconds ?? DEFAULT_CLOUD_TASKS_DISPATCH_DEADLINE_SECONDS;

  return {
    provider: 'cloud_tasks',

    async enqueueTask(taskParams: EnqueueIngestionTaskParams): Promise<EnqueueIngestionTaskResult> {
      const taskName = buildCloudTasksTaskName(config, taskParams.taskId);

      // Minimal payload: only job identity & type; never embed credentials or trusted tenant/status fields
      const bodyObj: Record<string, any> = {
        jobId: taskParams.jobId,
        jobType: taskParams.jobType,
        ...(typeof taskParams.dispatchEpoch === 'number'
          ? { dispatchEpoch: taskParams.dispatchEpoch }
          : {}),
      };
      const bodyBase64 = Buffer.from(JSON.stringify(bodyObj), 'utf8').toString('base64');

      let scheduleTime: { seconds: number; nanos: number } | undefined;
      if (taskParams.scheduleTimeIso) {
        const ms = Date.parse(taskParams.scheduleTimeIso);
        if (Number.isFinite(ms)) {
          const seconds = Math.floor(ms / 1000);
          const nanos = (ms % 1000) * 1_000_000;
          scheduleTime = { seconds, nanos };
        }
      }

      const taskPayload: CloudTasksHttpTaskPayload = {
        name: taskName,
        ...(scheduleTime ? { scheduleTime } : {}),
        dispatchDeadline: { seconds: dispatchDeadlineSeconds, nanos: 0 },
        httpRequest: {
          httpMethod: 'POST',
          url: config.workerUrl,
          headers: {
            'Content-Type': 'application/json',
          },
          body: bodyBase64,
          oidcToken: {
            serviceAccountEmail: config.serviceAccountEmail.trim(),
            audience,
          },
        },
      };

      try {
        const created = await client.createTask({ parent, task: taskPayload });
        return { taskName: created.name || taskName };
      } catch (err: any) {
        if (isCloudTasksAlreadyExistsError(err)) {
          if (typeof client.getTask !== 'function') {
            return { taskName, alreadyExists: true, verifiedLogicalTask: false };
          }
          try {
            const existing = await client.getTask({ name: taskName });
            const existingBody = existing?.httpRequest?.body;
            if (
              !existing ||
              existing.name !== taskName ||
              typeof existingBody !== 'string' ||
              existingBody.length === 0 ||
              existingBody !== existingBody.trim() ||
              existingBody.length % 4 !== 0 ||
              !/^[A-Za-z0-9+/]+={0,2}$/.test(existingBody)
            ) {
              return { taskName, alreadyExists: true, verifiedLogicalTask: false };
            }

            const decodedBuf = Buffer.from(existingBody, 'base64');
            // Reject non-canonical base64 (e.g. non-zero padding bits or permissive partial decoding)
            if (decodedBuf.toString('base64') !== existingBody) {
              return { taskName, alreadyExists: true, verifiedLogicalTask: false };
            }
            const decodedRaw = decodedBuf.toString('utf8');
            const decoded = JSON.parse(decodedRaw) as {
              jobId?: unknown;
              dispatchEpoch?: unknown;
            };
            if (!decoded || typeof decoded !== 'object' || decoded.jobId !== taskParams.jobId) {
              return { taskName, alreadyExists: true, verifiedLogicalTask: false };
            }

            const expectedEpoch =
              typeof taskParams.dispatchEpoch === 'number' ? taskParams.dispatchEpoch : 0;

            if (decoded.dispatchEpoch === undefined) {
              // Legacy task body without dispatchEpoch is compatible ONLY with epoch 0
              return {
                taskName,
                alreadyExists: true,
                verifiedLogicalTask: expectedEpoch === 0,
              };
            }

            if (
              typeof decoded.dispatchEpoch !== 'number' ||
              !Number.isInteger(decoded.dispatchEpoch)
            ) {
              return { taskName, alreadyExists: true, verifiedLogicalTask: false };
            }

            return {
              taskName,
              alreadyExists: true,
              verifiedLogicalTask: decoded.dispatchEpoch === expectedEpoch,
            };
          } catch {
            return { taskName, alreadyExists: true, verifiedLogicalTask: false };
          }
        }

        const classified = classifyCloudTasksError(err);
        throw new CloudTasksAdapterError(classified.code, classified.message, classified.transient);
      }
    },
  };
}

