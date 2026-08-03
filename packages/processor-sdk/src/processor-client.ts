import {
  claimJobRequestSchema,
  claimJobResponseSchema,
  completeJobAttemptRequestSchema,
  completeJobAttemptResponseSchema,
  failJobAttemptRequestSchema,
  failJobAttemptResponseSchema,
  heartbeatLeaseRequestSchema,
  heartbeatLeaseResponseSchema,
  processorHeartbeatRequestSchema,
  processorHeartbeatResponseSchema,
  processorRegistryListResponseSchema,
  processorRegistryResponseSchema,
  registerProcessorRequestSchema,
  reportJobProgressRequestSchema,
  reportJobProgressResponseSchema,
  updateProcessorCapabilitiesRequestSchema,
  uuidV7Schema,
  type ClaimJobRequest,
  type ClaimJobResponse,
  type ClaimRejection,
  type ClaimedJob,
  type CompleteJobAttemptResponse,
  type FailJobAttemptRequest,
  type FailJobAttemptResponse,
  type HeartbeatLeaseRequest,
  type HeartbeatLeaseResponse,
  type ProcessorHeartbeatRequest,
  type ProcessorHeartbeatResponse,
  type ProcessorRegistryListResponse,
  type ProcessorRegistryResponse,
  type RegisterProcessorRequest,
  type ReportJobProgressRequest,
  type ReportJobProgressResponse,
  type UpdateProcessorCapabilitiesRequest,
} from '@helix/contracts';

import { HelixRequestValidationError } from './errors.js';
import {
  HelixHttpClient,
  type AccessToken,
  type FetchLike,
  type RequestOptions,
  type ResponseSchema,
} from './http-client.js';

export type { AccessToken, FetchLike, RequestOptions } from './http-client.js';

export interface HelixProcessorClientOptions {
  readonly baseUrl: string | URL;
  readonly agentToken: AccessToken;
  readonly fetch?: FetchLike;
  readonly defaultHeaders?: Readonly<Record<string, string>>;
}

export interface JobAttemptHandle {
  readonly jobId: string;
  readonly attemptId: string;
  readonly leaseId: string;
}

export interface PollJobContext extends JobAttemptHandle {
  readonly signal?: AbortSignal;
  heartbeat(request?: HeartbeatLeaseRequest): Promise<HeartbeatLeaseResponse>;
  progress(request: ReportJobProgressRequest): Promise<ReportJobProgressResponse>;
}

export interface PollOptions {
  readonly signal?: AbortSignal;
  readonly leaseTtlSeconds?: number;
  readonly idleDelayMs?: number;
  readonly errorDelayMs?: number;
  readonly maxJobs?: number;
  readonly stopOnClaimError?: boolean;
  readonly stopOnHandlerError?: boolean;
  readonly failureCode?: string;
  readonly onError?: (error: unknown) => void | Promise<void>;
  readonly onRejection?: (rejection: ClaimRejection) => void | Promise<void>;
  readonly mapFailure?: (error: unknown) => FailJobAttemptRequest;
}

export interface PollResult {
  readonly claimed: number;
  readonly completed: number;
  readonly failed: number;
}

export class HelixProcessorClient {
  private readonly http: HelixHttpClient;

  constructor(options: HelixProcessorClientOptions) {
    this.http = new HelixHttpClient({
      baseUrl: options.baseUrl,
      token: options.agentToken,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.defaultHeaders === undefined
        ? {}
        : { defaultHeaders: options.defaultHeaders }),
    });
  }

  async register(
    request: RegisterProcessorRequest,
    options: RequestOptions = {},
  ): Promise<ProcessorRegistryResponse> {
    return this.request(
      'processors.register',
      'POST',
      'api/v1/processors/register',
      registerProcessorRequestSchema,
      request,
      processorRegistryResponseSchema,
      options,
    );
  }

  async heartbeatProcessor(
    processorId: string,
    request: ProcessorHeartbeatRequest,
    options: RequestOptions = {},
  ): Promise<ProcessorHeartbeatResponse> {
    const id = parseUuid('processors.heartbeat.processorId', processorId);
    return this.request(
      'processors.heartbeat',
      'POST',
      `api/v1/processors/${encodeURIComponent(id)}/heartbeat`,
      processorHeartbeatRequestSchema,
      request,
      processorHeartbeatResponseSchema,
      options,
    );
  }

  async updateCapabilities(
    processorId: string,
    request: UpdateProcessorCapabilitiesRequest,
    options: RequestOptions = {},
  ): Promise<ProcessorRegistryResponse> {
    const id = parseUuid('processors.updateCapabilities.processorId', processorId);
    return this.request(
      'processors.updateCapabilities',
      'PATCH',
      `api/v1/processors/${encodeURIComponent(id)}/capabilities`,
      updateProcessorCapabilitiesRequestSchema,
      request,
      processorRegistryResponseSchema,
      options,
    );
  }

  async listProcessors(
    options: RequestOptions = {},
  ): Promise<ProcessorRegistryListResponse> {
    return this.http.json({
      operation: 'processors.list',
      method: 'GET',
      path: 'api/v1/processors',
      schema: processorRegistryListResponseSchema,
      ...requestFields(options),
    });
  }

  async claim(
    request: ClaimJobRequest = {},
    options: RequestOptions = {},
  ): Promise<ClaimJobResponse> {
    return this.request(
      'jobs.claim',
      'POST',
      'api/v1/jobs/claim',
      claimJobRequestSchema,
      request,
      claimJobResponseSchema,
      options,
    );
  }

  async heartbeat(
    attempt: JobAttemptHandle | ClaimedJob,
    request: HeartbeatLeaseRequest = {},
    options: RequestOptions = {},
  ): Promise<HeartbeatLeaseResponse> {
    const handle = parseHandle('jobs.heartbeat', attempt);
    return this.request(
      'jobs.heartbeat',
      'POST',
      `api/v1/jobs/${encodeURIComponent(handle.jobId)}/leases/${encodeURIComponent(handle.leaseId)}/heartbeat`,
      heartbeatLeaseRequestSchema,
      request,
      heartbeatLeaseResponseSchema,
      options,
    );
  }

  async progress(
    attempt: JobAttemptHandle | ClaimedJob,
    request: ReportJobProgressRequest,
    options: RequestOptions = {},
  ): Promise<ReportJobProgressResponse> {
    const handle = parseHandle('jobs.progress', attempt);
    return this.request(
      'jobs.progress',
      'POST',
      attemptPath(handle, 'progress'),
      reportJobProgressRequestSchema,
      request,
      reportJobProgressResponseSchema,
      options,
    );
  }

  async complete(
    attempt: JobAttemptHandle | ClaimedJob,
    options: RequestOptions = {},
  ): Promise<CompleteJobAttemptResponse> {
    const handle = parseHandle('jobs.complete', attempt);
    return this.request(
      'jobs.complete',
      'POST',
      attemptPath(handle, 'complete'),
      completeJobAttemptRequestSchema,
      {},
      completeJobAttemptResponseSchema,
      options,
    );
  }

  async fail(
    attempt: JobAttemptHandle | ClaimedJob,
    request: FailJobAttemptRequest,
    options: RequestOptions = {},
  ): Promise<FailJobAttemptResponse> {
    const handle = parseHandle('jobs.fail', attempt);
    return this.request(
      'jobs.fail',
      'POST',
      attemptPath(handle, 'fail'),
      failJobAttemptRequestSchema,
      request,
      failJobAttemptResponseSchema,
      options,
    );
  }

  async poll(
    handler: (claim: ClaimedJob, context: PollJobContext) => void | Promise<void>,
    options: PollOptions = {},
  ): Promise<PollResult> {
    const settings = parsePollOptions(options);
    let claimed = 0;
    let completed = 0;
    let failed = 0;

    while (!isAborted(settings.signal) && claimed < settings.maxJobs) {
      let response: ClaimJobResponse;

      try {
        response = await this.claim(
          settings.leaseTtlSeconds === undefined
            ? {}
            : { leaseTtlSeconds: settings.leaseTtlSeconds },
          requestSignal(settings.signal),
        );
      } catch (error) {
        if (isAborted(settings.signal)) {
          break;
        }

        await settings.onError?.(error);

        if (settings.stopOnClaimError) {
          throw error;
        }

        if (!await delay(settings.errorDelayMs, settings.signal)) {
          break;
        }
        continue;
      }

      if (response.claim === null) {
        if (response.rejection !== undefined && response.rejection !== null) {
          await settings.onRejection?.(response.rejection);
        }

        if (!await delay(settings.idleDelayMs, settings.signal)) {
          break;
        }
        continue;
      }

      const claim = response.claim;
      const handle = parseHandle('jobs.poll.claim', claim);
      const context: PollJobContext = {
        ...handle,
        ...(settings.signal === undefined ? {} : { signal: settings.signal }),
        heartbeat: (request = {}) => this.heartbeat(
          handle,
          request,
          requestSignal(settings.signal),
        ),
        progress: (request) => this.progress(
          handle,
          request,
          requestSignal(settings.signal),
        ),
      };
      claimed += 1;

      let handlerError: unknown;
      let handlerFailed = false;

      try {
        await handler(claim, context);
      } catch (error) {
        handlerError = error;
        handlerFailed = true;
      }

      if (handlerFailed) {
        if (isAborted(settings.signal)) {
          break;
        }

        const failure = settings.mapFailure?.(handlerError) ?? defaultFailure(handlerError, settings.failureCode);
        await this.fail(handle, failure, requestSignal(settings.signal));
        failed += 1;
        await settings.onError?.(handlerError);

        if (settings.stopOnHandlerError) {
          throw handlerError;
        }

        continue;
      }

      if (isAborted(settings.signal)) {
        break;
      }

      try {
        await this.complete(handle, requestSignal(settings.signal));
        completed += 1;
      } catch (error) {
        if (isAborted(settings.signal)) {
          break;
        }

        await settings.onError?.(error);
        throw error;
      }
    }

    return { claimed, completed, failed };
  }

  private async request<Input, Output>(
    operation: string,
    method: 'POST' | 'PATCH',
    path: string,
    inputSchema: ResponseSchema<Input>,
    input: unknown,
    outputSchema: ResponseSchema<Output>,
    options: RequestOptions,
  ): Promise<Output> {
    const body = parseInput(operation, inputSchema, input);
    return this.http.json({
      operation,
      method,
      path,
      body,
      schema: outputSchema,
      ...requestFields(options),
    });
  }
}

interface ParsedPollOptions {
  readonly signal?: AbortSignal;
  readonly leaseTtlSeconds?: number;
  readonly idleDelayMs: number;
  readonly errorDelayMs: number;
  readonly maxJobs: number;
  readonly stopOnClaimError: boolean;
  readonly stopOnHandlerError: boolean;
  readonly failureCode: string;
  readonly onError?: (error: unknown) => void | Promise<void>;
  readonly onRejection?: (rejection: ClaimRejection) => void | Promise<void>;
  readonly mapFailure?: (error: unknown) => FailJobAttemptRequest;
}

function parsePollOptions(options: PollOptions): ParsedPollOptions {
  const idleDelayMs = options.idleDelayMs ?? 1_000;
  const errorDelayMs = options.errorDelayMs ?? 1_000;
  const maxJobs = options.maxJobs ?? Number.POSITIVE_INFINITY;
  const failureCode = options.failureCode ?? 'processor_handler_failed';

  if (!Number.isFinite(idleDelayMs) || idleDelayMs < 0) {
    throw new HelixRequestValidationError('jobs.poll.idleDelayMs', undefined);
  }

  if (!Number.isFinite(errorDelayMs) || errorDelayMs < 0) {
    throw new HelixRequestValidationError('jobs.poll.errorDelayMs', undefined);
  }

  if (maxJobs !== Number.POSITIVE_INFINITY && (!Number.isInteger(maxJobs) || maxJobs < 1)) {
    throw new HelixRequestValidationError('jobs.poll.maxJobs', undefined);
  }

  parseInput('jobs.poll.failureCode', failJobAttemptRequestSchema, { failureCode });

  if (options.leaseTtlSeconds !== undefined) {
    parseInput('jobs.poll.leaseTtlSeconds', claimJobRequestSchema, {
      leaseTtlSeconds: options.leaseTtlSeconds,
    });
  }

  return {
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.leaseTtlSeconds === undefined
      ? {}
      : { leaseTtlSeconds: options.leaseTtlSeconds }),
    idleDelayMs,
    errorDelayMs,
    maxJobs,
    stopOnClaimError: options.stopOnClaimError ?? true,
    stopOnHandlerError: options.stopOnHandlerError ?? false,
    failureCode,
    ...(options.onError === undefined ? {} : { onError: options.onError }),
    ...(options.onRejection === undefined ? {} : { onRejection: options.onRejection }),
    ...(options.mapFailure === undefined ? {} : { mapFailure: options.mapFailure }),
  };
}

function parseHandle(operation: string, value: JobAttemptHandle | ClaimedJob): JobAttemptHandle {
  if ('job' in value) {
    return {
      jobId: parseUuid(`${operation}.jobId`, value.job.id),
      attemptId: parseUuid(`${operation}.attemptId`, value.attempt.id),
      leaseId: parseUuid(`${operation}.leaseId`, value.lease.id),
    };
  }

  return {
    jobId: parseUuid(`${operation}.jobId`, value.jobId),
    attemptId: parseUuid(`${operation}.attemptId`, value.attemptId),
    leaseId: parseUuid(`${operation}.leaseId`, value.leaseId),
  };
}

function attemptPath(handle: JobAttemptHandle, action: 'progress' | 'complete' | 'fail'): string {
  return `api/v1/jobs/${encodeURIComponent(handle.jobId)}/attempts/${encodeURIComponent(handle.attemptId)}/leases/${encodeURIComponent(handle.leaseId)}/${action}`;
}

function parseInput<T>(operation: string, schema: ResponseSchema<T>, value: unknown): T {
  try {
    return schema.parse(value);
  } catch (error) {
    throw new HelixRequestValidationError(operation, error);
  }
}

function parseUuid(operation: string, value: string): string {
  return parseInput(operation, uuidV7Schema, value);
}

function requestFields(options: RequestOptions): RequestOptions {
  return {
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.headers === undefined ? {} : { headers: options.headers }),
  };
}

function requestSignal(signal: AbortSignal | undefined): RequestOptions {
  return signal === undefined ? {} : { signal };
}

function defaultFailure(error: unknown, failureCode: string): FailJobAttemptRequest {
  const message = error instanceof Error ? error.message.trim() : '';
  return {
    failureCode,
    ...(message.length === 0 ? {} : { failureMessage: message }),
  };
}

async function delay(milliseconds: number, signal: AbortSignal | undefined): Promise<boolean> {
  if (isAborted(signal)) {
    return false;
  }

  if (milliseconds === 0) {
    await Promise.resolve();
    return !isAborted(signal);
  }

  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, milliseconds);
    const onAbort = () => {
      clearTimeout(timeout);
      resolve(false);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}
