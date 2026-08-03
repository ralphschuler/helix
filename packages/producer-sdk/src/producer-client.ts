import {
  completeWorkflowApprovalRequestSchema,
  createJobRequestSchema,
  createScheduleRequestSchema,
  createWorkflowRequestSchema,
  deliverWorkflowSignalRequestSchema,
  idempotencyKeySchema,
  jobHistoryResponseSchema,
  jobListResponseSchema,
  jobResponseSchema,
  pauseWorkflowRunRequestSchema,
  publishWorkflowRequestSchema,
  resumeWorkflowRunRequestSchema,
  scheduleListResponseSchema,
  scheduleResponseSchema,
  startWorkflowRunRequestSchema,
  updateScheduleRequestSchema,
  updateWorkflowDraftRequestSchema,
  uuidV7Schema,
  workflowApprovalResponseSchema,
  workflowListResponseSchema,
  workflowResponseSchema,
  workflowRunListResponseSchema,
  workflowRunResponseSchema,
  workflowSignalResponseSchema,
  workflowVersionResponseSchema,
  type CompleteWorkflowApprovalRequest,
  type CreateJobRequest,
  type CreateScheduleRequest,
  type CreateWorkflowRequest,
  type DeliverWorkflowSignalRequest,
  type JobHistoryResponse,
  type JobListResponse,
  type JobResponse,
  type ScheduleListResponse,
  type ScheduleResponse,
  type StartWorkflowRunRequest,
  type UpdateScheduleRequest,
  type UpdateWorkflowDraftRequest,
  type WorkflowApprovalResponse,
  type WorkflowRunRecord,
  type WorkflowSignalResponse,
} from '@helix/contracts';

import { HelixRequestValidationError } from './errors.js';
import {
  HelixHttpClient,
  type AccessToken,
  type FetchLike,
  type RequestOptions,
  type ResponseSchema,
} from './http-client.js';
import { parseHelixEventStream, type HelixRuntimeEvent } from './sse.js';

export type { AccessToken, FetchLike, RequestOptions } from './http-client.js';

export interface HelixProducerClientOptions {
  readonly baseUrl: string | URL;
  readonly apiKey: AccessToken;
  readonly fetch?: FetchLike;
  readonly defaultHeaders?: Readonly<Record<string, string>>;
}

export interface StreamOptions extends RequestOptions {
  readonly cursor?: string;
  readonly limit?: number;
}

export interface JobStreamOptions extends StreamOptions {
  readonly workflowId?: string;
  readonly metadata?: Readonly<Record<string, string>>;
}

export interface IdempotentRequestOptions extends RequestOptions {
  readonly idempotencyKey: string;
}

export class HelixProducerClient {
  readonly jobs: JobsApi;
  readonly workflows: WorkflowsApi;
  readonly schedules: SchedulesApi;

  constructor(options: HelixProducerClientOptions) {
    const http = new HelixHttpClient({
      baseUrl: options.baseUrl,
      token: options.apiKey,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.defaultHeaders === undefined
        ? {}
        : { defaultHeaders: options.defaultHeaders }),
    });

    this.jobs = new JobsApi(http);
    this.workflows = new WorkflowsApi(http);
    this.schedules = new SchedulesApi(http);
  }
}

export class JobsApi {
  constructor(private readonly http: HelixHttpClient) {}

  async create(
    request: CreateJobRequest,
    options: IdempotentRequestOptions,
  ): Promise<JobResponse> {
    const body = parseInput('jobs.create', createJobRequestSchema, request);
    const idempotencyKey = parseInput(
      'jobs.create.idempotencyKey',
      idempotencyKeySchema,
      options.idempotencyKey,
    );

    return this.http.json({
      operation: 'jobs.create',
      method: 'POST',
      path: 'api/v1/jobs',
      body,
      schema: jobResponseSchema,
      headers: { ...options.headers, 'idempotency-key': idempotencyKey },
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  }

  async list(options: RequestOptions = {}): Promise<JobListResponse> {
    return this.http.json({
      operation: 'jobs.list',
      method: 'GET',
      path: 'api/v1/jobs',
      schema: jobListResponseSchema,
      ...requestFields(options),
    });
  }

  async get(jobId: string, options: RequestOptions = {}): Promise<JobResponse> {
    const id = parseUuid('jobs.get.jobId', jobId);

    return this.http.json({
      operation: 'jobs.get',
      method: 'GET',
      path: `api/v1/jobs/${encodeURIComponent(id)}`,
      schema: jobResponseSchema,
      ...requestFields(options),
    });
  }

  async history(jobId: string, options: RequestOptions = {}): Promise<JobHistoryResponse> {
    const id = parseUuid('jobs.history.jobId', jobId);

    return this.http.json({
      operation: 'jobs.history',
      method: 'GET',
      path: `api/v1/jobs/${encodeURIComponent(id)}/history`,
      schema: jobHistoryResponseSchema,
      ...requestFields(options),
    });
  }

  async *stream(options: JobStreamOptions = {}): AsyncGenerator<HelixRuntimeEvent> {
    const query = streamQuery(options);

    if (options.workflowId !== undefined) {
      query.set('workflowId', parseUuid('jobs.stream.workflowId', options.workflowId));
    }

    for (const [key, value] of Object.entries(options.metadata ?? {})) {
      if (key.trim().length === 0 || value.trim().length === 0) {
        throw new HelixRequestValidationError('jobs.stream.metadata', undefined);
      }

      query.set(`metadata.${key}`, value);
    }

    const response = await this.http.raw({
      method: 'GET',
      path: withQuery('api/v1/jobs/stream', query),
      accept: 'text/event-stream',
      ...requestFields(options),
    });

    yield* parseHelixEventStream(response);
  }
}

export class WorkflowsApi {
  constructor(private readonly http: HelixHttpClient) {}

  async create(request: CreateWorkflowRequest, options: RequestOptions = {}) {
    const body = parseInput('workflows.create', createWorkflowRequestSchema, request);
    return this.http.json({
      operation: 'workflows.create',
      method: 'POST',
      path: 'api/v1/workflows',
      body,
      schema: workflowResponseSchema,
      ...requestFields(options),
    });
  }

  async list(options: RequestOptions = {}) {
    return this.http.json({
      operation: 'workflows.list',
      method: 'GET',
      path: 'api/v1/workflows',
      schema: workflowListResponseSchema,
      ...requestFields(options),
    });
  }

  async get(workflowId: string, options: RequestOptions = {}) {
    const id = parseUuid('workflows.get.workflowId', workflowId);
    return this.http.json({
      operation: 'workflows.get',
      method: 'GET',
      path: `api/v1/workflows/${encodeURIComponent(id)}`,
      schema: workflowResponseSchema,
      ...requestFields(options),
    });
  }

  async updateDraft(
    workflowId: string,
    request: UpdateWorkflowDraftRequest,
    options: RequestOptions = {},
  ) {
    const id = parseUuid('workflows.updateDraft.workflowId', workflowId);
    const body = parseInput(
      'workflows.updateDraft',
      updateWorkflowDraftRequestSchema,
      request,
    );
    return this.http.json({
      operation: 'workflows.updateDraft',
      method: 'PATCH',
      path: `api/v1/workflows/${encodeURIComponent(id)}`,
      body,
      schema: workflowResponseSchema,
      ...requestFields(options),
    });
  }

  async publish(workflowId: string, options: RequestOptions = {}) {
    const id = parseUuid('workflows.publish.workflowId', workflowId);
    const body = parseInput('workflows.publish', publishWorkflowRequestSchema, {});
    return this.http.json({
      operation: 'workflows.publish',
      method: 'POST',
      path: `api/v1/workflows/${encodeURIComponent(id)}/publish`,
      body,
      schema: workflowVersionResponseSchema,
      ...requestFields(options),
    });
  }

  async listRuns(workflowId: string, options: RequestOptions = {}) {
    const id = parseUuid('workflows.listRuns.workflowId', workflowId);
    return this.http.json({
      operation: 'workflows.listRuns',
      method: 'GET',
      path: `api/v1/workflows/${encodeURIComponent(id)}/runs`,
      schema: workflowRunListResponseSchema,
      ...requestFields(options),
    });
  }

  async getRun(workflowId: string, runId: string, options: RequestOptions = {}) {
    const workflow = parseUuid('workflows.getRun.workflowId', workflowId);
    const run = parseUuid('workflows.getRun.runId', runId);
    return this.http.json({
      operation: 'workflows.getRun',
      method: 'GET',
      path: `api/v1/workflows/${encodeURIComponent(workflow)}/runs/${encodeURIComponent(run)}`,
      schema: workflowRunResponseSchema,
      ...requestFields(options),
    });
  }

  async startRun(
    workflowId: string,
    request: StartWorkflowRunRequest,
    options: IdempotentRequestOptions,
  ): Promise<{ readonly run: WorkflowRunRecord }> {
    const workflow = parseUuid('workflows.startRun.workflowId', workflowId);
    const body = parseInput('workflows.startRun', startWorkflowRunRequestSchema, request);
    const idempotencyKey = parseInput(
      'workflows.startRun.idempotencyKey',
      idempotencyKeySchema,
      options.idempotencyKey,
    );
    return this.http.json({
      operation: 'workflows.startRun',
      method: 'POST',
      path: `api/v1/workflows/${encodeURIComponent(workflow)}/runs`,
      body,
      headers: { ...options.headers, 'idempotency-key': idempotencyKey },
      schema: workflowRunResponseSchema,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  }

  async pauseRun(workflowId: string, runId: string, options: RequestOptions = {}) {
    return this.changeRunState('pause', workflowId, runId, options);
  }

  async resumeRun(workflowId: string, runId: string, options: RequestOptions = {}) {
    return this.changeRunState('resume', workflowId, runId, options);
  }

  async deliverSignal(
    workflowId: string,
    request: DeliverWorkflowSignalRequest,
    options: RequestOptions = {},
  ): Promise<WorkflowSignalResponse> {
    const workflow = parseUuid('workflows.deliverSignal.workflowId', workflowId);
    const body = parseInput(
      'workflows.deliverSignal',
      deliverWorkflowSignalRequestSchema,
      request,
    );
    return this.http.json({
      operation: 'workflows.deliverSignal',
      method: 'POST',
      path: `api/v1/signals/${encodeURIComponent(workflow)}`,
      body,
      schema: workflowSignalResponseSchema,
      ...requestFields(options),
    });
  }

  async completeApproval(
    workflowId: string,
    runId: string,
    stepId: string,
    request: CompleteWorkflowApprovalRequest,
    options: RequestOptions = {},
  ): Promise<WorkflowApprovalResponse> {
    const workflow = parseUuid('workflows.completeApproval.workflowId', workflowId);
    const run = parseUuid('workflows.completeApproval.runId', runId);

    if (stepId.trim().length === 0) {
      throw new HelixRequestValidationError(
        'workflows.completeApproval.stepId',
        undefined,
      );
    }

    const body = parseInput(
      'workflows.completeApproval',
      completeWorkflowApprovalRequestSchema,
      request,
    );
    return this.http.json({
      operation: 'workflows.completeApproval',
      method: 'POST',
      path: `api/v1/workflows/${encodeURIComponent(workflow)}/runs/${encodeURIComponent(run)}/approvals/${encodeURIComponent(stepId)}`,
      body,
      schema: workflowApprovalResponseSchema,
      ...requestFields(options),
    });
  }

  async *stream(
    workflowId: string,
    options: StreamOptions = {},
  ): AsyncGenerator<HelixRuntimeEvent> {
    const id = parseUuid('workflows.stream.workflowId', workflowId);
    const response = await this.http.raw({
      method: 'GET',
      path: withQuery(
        `api/v1/workflows/${encodeURIComponent(id)}/stream`,
        streamQuery(options),
      ),
      accept: 'text/event-stream',
      ...requestFields(options),
    });

    yield* parseHelixEventStream(response);
  }

  private async changeRunState(
    action: 'pause' | 'resume',
    workflowId: string,
    runId: string,
    options: RequestOptions,
  ) {
    const workflow = parseUuid(`workflows.${action}Run.workflowId`, workflowId);
    const run = parseUuid(`workflows.${action}Run.runId`, runId);
    const schema = action === 'pause'
      ? pauseWorkflowRunRequestSchema
      : resumeWorkflowRunRequestSchema;
    const body = parseInput(`workflows.${action}Run`, schema, {});
    return this.http.json({
      operation: `workflows.${action}Run`,
      method: 'POST',
      path: `api/v1/workflows/${encodeURIComponent(workflow)}/runs/${encodeURIComponent(run)}/${action}`,
      body,
      schema: workflowRunResponseSchema,
      ...requestFields(options),
    });
  }
}

export class SchedulesApi {
  constructor(private readonly http: HelixHttpClient) {}

  async create(request: CreateScheduleRequest, options: RequestOptions = {}): Promise<ScheduleResponse> {
    const body = parseInput('schedules.create', createScheduleRequestSchema, request);
    return this.http.json({
      operation: 'schedules.create',
      method: 'POST',
      path: 'api/v1/schedules',
      body,
      schema: scheduleResponseSchema,
      ...requestFields(options),
    });
  }

  async list(options: RequestOptions = {}): Promise<ScheduleListResponse> {
    return this.http.json({
      operation: 'schedules.list',
      method: 'GET',
      path: 'api/v1/schedules',
      schema: scheduleListResponseSchema,
      ...requestFields(options),
    });
  }

  async get(scheduleId: string, options: RequestOptions = {}): Promise<ScheduleResponse> {
    const id = parseUuid('schedules.get.scheduleId', scheduleId);
    return this.http.json({
      operation: 'schedules.get',
      method: 'GET',
      path: `api/v1/schedules/${encodeURIComponent(id)}`,
      schema: scheduleResponseSchema,
      ...requestFields(options),
    });
  }

  async update(
    scheduleId: string,
    request: UpdateScheduleRequest,
    options: RequestOptions = {},
  ): Promise<ScheduleResponse> {
    const id = parseUuid('schedules.update.scheduleId', scheduleId);
    const body = parseInput('schedules.update', updateScheduleRequestSchema, request);
    return this.http.json({
      operation: 'schedules.update',
      method: 'PATCH',
      path: `api/v1/schedules/${encodeURIComponent(id)}`,
      body,
      schema: scheduleResponseSchema,
      ...requestFields(options),
    });
  }

  async delete(scheduleId: string, options: RequestOptions = {}): Promise<void> {
    const id = parseUuid('schedules.delete.scheduleId', scheduleId);
    await this.http.empty({
      method: 'DELETE',
      path: `api/v1/schedules/${encodeURIComponent(id)}`,
      ...requestFields(options),
    });
  }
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

function streamQuery(options: StreamOptions): URLSearchParams {
  const query = new URLSearchParams();

  if (options.cursor !== undefined) {
    if (options.cursor.trim().length === 0) {
      throw new HelixRequestValidationError('stream.cursor', undefined);
    }

    query.set('cursor', options.cursor);
  }

  if (options.limit !== undefined) {
    if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 500) {
      throw new HelixRequestValidationError('stream.limit', undefined);
    }

    query.set('limit', String(options.limit));
  }

  return query;
}

function withQuery(path: string, query: URLSearchParams): string {
  const encoded = query.toString();
  return encoded.length === 0 ? path : `${path}?${encoded}`;
}
