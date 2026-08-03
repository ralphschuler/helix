import { setTimeout as delay } from 'node:timers/promises';

import type { AuthContext, TenantProjectScope } from '@helix/contracts';
import type { Kysely } from 'kysely';

import type { HelixDatabase } from '../db/schema.js';
import type { JobService } from '../features/jobs/job-service.js';
import type { WorkflowService } from '../features/workflows/workflow-service.js';
import {
  createKafkaRuntimeEventProducerFromEnvironment,
  type KafkaRuntimeEnvironment,
} from '../features/runtime/kafka-event-producer.js';
import {
  KyselyRuntimeOutboxPublisherStore,
  RuntimeOutboxPublisher,
  type RuntimeEventProducer,
  type RuntimeOutboxPublishResult,
} from '../features/runtime/outbox-publisher.js';

const defaultLeaseBatchSize = 100;
const defaultLeasePollIntervalMs = 250;
const defaultLeaseIdleBackoffMs = 2_000;
const defaultLeaseErrorBackoffMs = 5_000;
const defaultOutboxBatchSize = 100;
const defaultOutboxPollIntervalMs = 50;
const defaultOutboxIdleBackoffMs = 1_000;
const defaultOutboxErrorBackoffMs = 5_000;
const defaultOutboxRetryDelayMs = 5_000;
const defaultWorkflowPollIntervalMs = 1_000;
const defaultWorkflowIdleBackoffMs = 2_000;
const defaultWorkflowErrorBackoffMs = 5_000;
const maxBatchSize = 1_000;
const maxDelayMs = 300_000;

export type RuntimeWorkerName = 'lease-expiry' | 'runtime-outbox' | 'workflow-maintenance';
export type RuntimeWorkerSleep = (
  durationMs: number,
  signal?: AbortSignal,
) => Promise<void>;

export interface RuntimeWorkerError {
  readonly worker: RuntimeWorkerName;
  readonly error: unknown;
  readonly scope?: TenantProjectScope;
}

export type RuntimeWorkerErrorHandler = (failure: RuntimeWorkerError) => void;

export interface ActiveProjectScopeStore {
  listActiveProjectScopes(): Promise<readonly TenantProjectScope[]>;
}

export class KyselyActiveProjectScopeStore implements ActiveProjectScopeStore {
  constructor(private readonly db: Kysely<HelixDatabase>) {}

  async listActiveProjectScopes(): Promise<readonly TenantProjectScope[]> {
    const projects = await this.db
      .selectFrom('projects')
      .select(['tenant_id', 'id'])
      .where('status', '=', 'active')
      .orderBy('tenant_id', 'asc')
      .orderBy('id', 'asc')
      .execute();

    return projects.map((project) => ({
      tenantId: project.tenant_id,
      projectId: project.id,
    }));
  }
}

export interface LeaseExpiryWorkerOptions {
  readonly scopeStore: ActiveProjectScopeStore;
  readonly jobService: Pick<JobService, 'expireLeases'>;
  readonly batchSize?: number;
  readonly onError?: RuntimeWorkerErrorHandler;
}

export interface LeaseExpirySweepResult {
  readonly scopesVisited: number;
  readonly failedScopes: number;
  readonly expiredLeases: number;
}

/** Sweeps every active project and keeps one broken scope from starving later scopes. */
export class LeaseExpiryWorker {
  private readonly scopeStore: ActiveProjectScopeStore;
  private readonly jobService: Pick<JobService, 'expireLeases'>;
  private readonly batchSize: number;
  private readonly onError: RuntimeWorkerErrorHandler | undefined;

  constructor(options: LeaseExpiryWorkerOptions) {
    this.scopeStore = options.scopeStore;
    this.jobService = options.jobService;
    this.batchSize = normalizePositiveInteger(
      options.batchSize,
      defaultLeaseBatchSize,
      'batchSize',
      maxBatchSize,
    );
    this.onError = options.onError;
  }

  async sweep(): Promise<LeaseExpirySweepResult> {
    const scopes = await this.scopeStore.listActiveProjectScopes();
    let failedScopes = 0;
    let expiredLeases = 0;

    for (const scope of scopes) {
      try {
        const expired = await this.jobService.expireLeases({
          tenantId: scope.tenantId,
          projectId: scope.projectId,
          limit: this.batchSize,
        });
        expiredLeases += expired.length;
      } catch (error) {
        failedScopes += 1;
        reportWorkerError(this.onError, {
          worker: 'lease-expiry',
          error,
          scope,
        });
      }
    }

    return {
      scopesVisited: scopes.length,
      failedScopes,
      expiredLeases,
    };
  }
}

export type WorkflowMaintenanceService = Pick<
  WorkflowService,
  'recoverActiveRuns' | 'wakeDueTimers'
>;

export interface WorkflowMaintenanceWorkerOptions {
  readonly scopeStore: ActiveProjectScopeStore;
  readonly workflowService: WorkflowMaintenanceService;
  readonly onError?: RuntimeWorkerErrorHandler;
}

export interface WorkflowMaintenanceSweepResult {
  readonly scopesVisited: number;
  readonly failedScopes: number;
  readonly timersCompleted: number;
  readonly runsInspected: number;
  readonly runsCompleted: number;
  readonly runsFailed: number;
}

/** Recovers durable workflow state for every active project without cross-scope failure coupling. */
export class WorkflowMaintenanceWorker {
  private readonly scopeStore: ActiveProjectScopeStore;
  private readonly workflowService: WorkflowMaintenanceService;
  private readonly onError: RuntimeWorkerErrorHandler | undefined;

  constructor(options: WorkflowMaintenanceWorkerOptions) {
    this.scopeStore = options.scopeStore;
    this.workflowService = options.workflowService;
    this.onError = options.onError;
  }

  async sweep(): Promise<WorkflowMaintenanceSweepResult> {
    const scopes = await this.scopeStore.listActiveProjectScopes();
    let failedScopes = 0;
    let timersCompleted = 0;
    let runsInspected = 0;
    let runsCompleted = 0;
    let runsFailed = 0;

    for (const scope of scopes) {
      try {
        const authContext = createWorkflowRuntimeAuthContext(scope);
        const timers = await this.workflowService.wakeDueTimers(authContext, scope);
        const recovery = await this.workflowService.recoverActiveRuns(authContext, scope);
        timersCompleted += timers.completed;
        runsInspected += recovery.inspected;
        runsCompleted += recovery.completed;
        runsFailed += recovery.failed;
      } catch (error) {
        failedScopes += 1;
        reportWorkerError(this.onError, {
          worker: 'workflow-maintenance',
          error,
          scope,
        });
      }
    }

    return {
      scopesVisited: scopes.length,
      failedScopes,
      timersCompleted,
      runsInspected,
      runsCompleted,
      runsFailed,
    };
  }
}

export function createWorkflowRuntimeAuthContext(scope: TenantProjectScope): AuthContext {
  return {
    ...scope,
    principal: { type: 'service', id: 'workflow-runtime' },
    permissions: ['workflows:start'],
  };
}

export interface RuntimeWorkerLoopTiming {
  readonly pollIntervalMs?: number;
  readonly idleBackoffMs?: number;
  readonly errorBackoffMs?: number;
}

export interface LeaseExpiryLoopOptions extends RuntimeWorkerLoopTiming {
  readonly worker: LeaseExpiryWorker;
  readonly signal?: AbortSignal;
  readonly sleep?: RuntimeWorkerSleep;
  readonly onError?: RuntimeWorkerErrorHandler;
}

export interface LeaseExpiryLoopResult {
  readonly ticks: number;
  readonly scopesVisited: number;
  readonly failedScopes: number;
  readonly expiredLeases: number;
  readonly errors: number;
  readonly stopped: 'aborted';
}

export async function runLeaseExpiryLoop(
  options: LeaseExpiryLoopOptions,
): Promise<LeaseExpiryLoopResult> {
  const signal = options.signal;
  const sleep = options.sleep ?? defaultSleep;
  const timing = normalizeLoopTiming(options, {
    pollIntervalMs: defaultLeasePollIntervalMs,
    idleBackoffMs: defaultLeaseIdleBackoffMs,
    errorBackoffMs: defaultLeaseErrorBackoffMs,
  });
  const stats = {
    ticks: 0,
    scopesVisited: 0,
    failedScopes: 0,
    expiredLeases: 0,
    errors: 0,
  };

  while (!isAborted(signal)) {
    let nextDelayMs: number;

    try {
      const result = await options.worker.sweep();
      stats.ticks += 1;
      stats.scopesVisited += result.scopesVisited;
      stats.failedScopes += result.failedScopes;
      stats.expiredLeases += result.expiredLeases;
      stats.errors += result.failedScopes;
      nextDelayMs = result.failedScopes > 0
        ? timing.errorBackoffMs
        : result.expiredLeases > 0
          ? timing.pollIntervalMs
          : timing.idleBackoffMs;
    } catch (error) {
      if (isAborted(signal)) {
        break;
      }

      stats.ticks += 1;
      stats.errors += 1;
      nextDelayMs = timing.errorBackoffMs;
      reportWorkerError(options.onError, { worker: 'lease-expiry', error });
    }

    if (!(await sleepWithoutThrowingOnAbort(sleep, nextDelayMs, signal))) {
      break;
    }
  }

  return { ...stats, stopped: 'aborted' };
}

export interface WorkflowMaintenanceLoopOptions extends RuntimeWorkerLoopTiming {
  readonly worker: WorkflowMaintenanceWorker;
  readonly signal?: AbortSignal;
  readonly sleep?: RuntimeWorkerSleep;
  readonly onError?: RuntimeWorkerErrorHandler;
}

export interface WorkflowMaintenanceLoopResult {
  readonly ticks: number;
  readonly scopesVisited: number;
  readonly failedScopes: number;
  readonly timersCompleted: number;
  readonly runsInspected: number;
  readonly runsCompleted: number;
  readonly runsFailed: number;
  readonly errors: number;
  readonly stopped: 'aborted';
}

export async function runWorkflowMaintenanceLoop(
  options: WorkflowMaintenanceLoopOptions,
): Promise<WorkflowMaintenanceLoopResult> {
  const signal = options.signal;
  const sleep = options.sleep ?? defaultSleep;
  const timing = normalizeLoopTiming(options, {
    pollIntervalMs: defaultWorkflowPollIntervalMs,
    idleBackoffMs: defaultWorkflowIdleBackoffMs,
    errorBackoffMs: defaultWorkflowErrorBackoffMs,
  });
  const stats = {
    ticks: 0,
    scopesVisited: 0,
    failedScopes: 0,
    timersCompleted: 0,
    runsInspected: 0,
    runsCompleted: 0,
    runsFailed: 0,
    errors: 0,
  };

  while (!isAborted(signal)) {
    let nextDelayMs: number;

    try {
      const result = await options.worker.sweep();
      stats.ticks += 1;
      stats.scopesVisited += result.scopesVisited;
      stats.failedScopes += result.failedScopes;
      stats.timersCompleted += result.timersCompleted;
      stats.runsInspected += result.runsInspected;
      stats.runsCompleted += result.runsCompleted;
      stats.runsFailed += result.runsFailed;
      stats.errors += result.failedScopes;
      const madeProgress =
        result.timersCompleted > 0 || result.runsCompleted > 0 || result.runsFailed > 0;
      nextDelayMs = result.failedScopes > 0
        ? timing.errorBackoffMs
        : madeProgress
          ? timing.pollIntervalMs
          : timing.idleBackoffMs;
    } catch (error) {
      if (isAborted(signal)) {
        break;
      }

      stats.ticks += 1;
      stats.errors += 1;
      nextDelayMs = timing.errorBackoffMs;
      reportWorkerError(options.onError, { worker: 'workflow-maintenance', error });
    }

    if (!(await sleepWithoutThrowingOnAbort(sleep, nextDelayMs, signal))) {
      break;
    }
  }

  return { ...stats, stopped: 'aborted' };
}

export interface RuntimeOutboxLoopOptions extends RuntimeWorkerLoopTiming {
  readonly publisher: Pick<RuntimeOutboxPublisher, 'publishDue'>;
  readonly signal?: AbortSignal;
  readonly sleep?: RuntimeWorkerSleep;
  readonly onError?: RuntimeWorkerErrorHandler;
}

export interface RuntimeOutboxLoopResult {
  readonly ticks: number;
  readonly attempted: number;
  readonly published: number;
  readonly failed: number;
  readonly errors: number;
  readonly stopped: 'aborted';
}

export async function runRuntimeOutboxLoop(
  options: RuntimeOutboxLoopOptions,
): Promise<RuntimeOutboxLoopResult> {
  const signal = options.signal;
  const sleep = options.sleep ?? defaultSleep;
  const timing = normalizeLoopTiming(options, {
    pollIntervalMs: defaultOutboxPollIntervalMs,
    idleBackoffMs: defaultOutboxIdleBackoffMs,
    errorBackoffMs: defaultOutboxErrorBackoffMs,
  });
  const stats = {
    ticks: 0,
    attempted: 0,
    published: 0,
    failed: 0,
    errors: 0,
  };

  while (!isAborted(signal)) {
    let nextDelayMs: number;

    try {
      const result = await options.publisher.publishDue();
      recordOutboxResult(stats, result);
      nextDelayMs = result.failed > 0
        ? timing.errorBackoffMs
        : result.attempted > 0
          ? timing.pollIntervalMs
          : timing.idleBackoffMs;
    } catch (error) {
      if (isAborted(signal)) {
        break;
      }

      stats.ticks += 1;
      stats.errors += 1;
      nextDelayMs = timing.errorBackoffMs;
      reportWorkerError(options.onError, { worker: 'runtime-outbox', error });
    }

    if (!(await sleepWithoutThrowingOnAbort(sleep, nextDelayMs, signal))) {
      break;
    }
  }

  return { ...stats, stopped: 'aborted' };
}

export interface RuntimeWorkerSupervisorOptions {
  readonly leaseExpiryWorker: LeaseExpiryWorker;
  readonly workflowMaintenanceWorker?: WorkflowMaintenanceWorker;
  readonly outboxPublisher: Pick<RuntimeOutboxPublisher, 'publishDue'>;
  readonly eventProducer: ManagedRuntimeEventProducer;
  readonly leaseTiming?: RuntimeWorkerLoopTiming;
  readonly workflowTiming?: RuntimeWorkerLoopTiming;
  readonly outboxTiming?: RuntimeWorkerLoopTiming;
  readonly onError?: RuntimeWorkerErrorHandler;
}

export interface ManagedRuntimeEventProducer extends RuntimeEventProducer {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
}

/** Starts all configured loops together and drains them before disconnecting Kafka. */
export class RuntimeWorkerSupervisor {
  private readonly options: RuntimeWorkerSupervisorOptions;
  private controller: AbortController | null = null;
  private workerPromises: readonly Promise<unknown>[] = [];
  private startPromise: Promise<void> | null = null;
  private stopPromise: Promise<void> | null = null;

  constructor(options: RuntimeWorkerSupervisorOptions) {
    this.options = options;
  }

  async start(): Promise<void> {
    if (this.stopPromise !== null) {
      await this.stopPromise;
    }

    if (this.controller !== null) {
      return;
    }

    if (this.startPromise === null) {
      const pending = this.startWorkers();
      this.startPromise = pending;

      try {
        await pending;
      } finally {
        if (this.startPromise === pending) {
          this.startPromise = null;
        }
      }

      return;
    }

    await this.startPromise;
  }

  async stop(): Promise<void> {
    if (this.stopPromise !== null) {
      await this.stopPromise;
      return;
    }

    const pending = this.stopWorkers();
    this.stopPromise = pending;

    try {
      await pending;
    } finally {
      if (this.stopPromise === pending) {
        this.stopPromise = null;
      }
    }
  }

  private async startWorkers(): Promise<void> {
    const controller = new AbortController();
    this.controller = controller;
    const leaseOptions = this.options.leaseTiming ?? {};
    const workflowOptions = this.options.workflowTiming ?? {};
    const outboxOptions = this.options.outboxTiming ?? {};
    const connection = this.options.eventProducer.connect().catch((error: unknown) => {
      reportWorkerError(this.options.onError, { worker: 'runtime-outbox', error });
    });
    const workerPromises: Promise<unknown>[] = [
      connection,
      runLeaseExpiryLoop({
        ...leaseOptions,
        worker: this.options.leaseExpiryWorker,
        signal: controller.signal,
        ...(this.options.onError === undefined ? {} : { onError: this.options.onError }),
      }),
      runRuntimeOutboxLoop({
        ...outboxOptions,
        publisher: this.options.outboxPublisher,
        signal: controller.signal,
        ...(this.options.onError === undefined ? {} : { onError: this.options.onError }),
      }),
    ];

    if (this.options.workflowMaintenanceWorker !== undefined) {
      workerPromises.push(runWorkflowMaintenanceLoop({
        ...workflowOptions,
        worker: this.options.workflowMaintenanceWorker,
        signal: controller.signal,
        ...(this.options.onError === undefined ? {} : { onError: this.options.onError }),
      }));
    }

    this.workerPromises = workerPromises;
  }

  private async stopWorkers(): Promise<void> {
    if (this.startPromise !== null) {
      try {
        await this.startPromise;
      } catch {
        await this.options.eventProducer.disconnect();
        return;
      }
    }

    const controller = this.controller;
    const workerPromises = this.workerPromises;
    controller?.abort();
    const results = await Promise.allSettled(workerPromises);
    this.controller = null;
    this.workerPromises = [];
    await this.options.eventProducer.disconnect();

    const failures = results
      .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      .map((result) => result.reason);

    if (failures.length > 0) {
      throw new AggregateError(failures, 'One or more Helix runtime workers failed while stopping.');
    }
  }
}

export interface RuntimeWorkersEnvironment extends KafkaRuntimeEnvironment {
  readonly HELIX_RUNTIME_LEASE_BATCH_SIZE?: string | undefined;
  readonly HELIX_RUNTIME_LEASE_POLL_INTERVAL_MS?: string | undefined;
  readonly HELIX_RUNTIME_LEASE_IDLE_BACKOFF_MS?: string | undefined;
  readonly HELIX_RUNTIME_LEASE_ERROR_BACKOFF_MS?: string | undefined;
  readonly HELIX_RUNTIME_OUTBOX_BATCH_SIZE?: string | undefined;
  readonly HELIX_RUNTIME_OUTBOX_POLL_INTERVAL_MS?: string | undefined;
  readonly HELIX_RUNTIME_OUTBOX_IDLE_BACKOFF_MS?: string | undefined;
  readonly HELIX_RUNTIME_OUTBOX_ERROR_BACKOFF_MS?: string | undefined;
  readonly HELIX_RUNTIME_OUTBOX_RETRY_DELAY_MS?: string | undefined;
  readonly HELIX_RUNTIME_WORKFLOW_POLL_INTERVAL_MS?: string | undefined;
  readonly HELIX_RUNTIME_WORKFLOW_IDLE_BACKOFF_MS?: string | undefined;
  readonly HELIX_RUNTIME_WORKFLOW_ERROR_BACKOFF_MS?: string | undefined;
}

export interface CreateKyselyRuntimeWorkerSupervisorOptions {
  readonly db: Kysely<HelixDatabase>;
  readonly jobService: Pick<JobService, 'expireLeases'>;
  readonly workflowService?: WorkflowMaintenanceService;
  readonly environment?: RuntimeWorkersEnvironment;
  readonly onError?: RuntimeWorkerErrorHandler;
}

export function createKyselyRuntimeWorkerSupervisor(
  options: CreateKyselyRuntimeWorkerSupervisorOptions,
): RuntimeWorkerSupervisor {
  const environment = options.environment ?? process.env;
  const eventProducer = createKafkaRuntimeEventProducerFromEnvironment(environment);
  const outboxPublisher = new RuntimeOutboxPublisher({
    store: new KyselyRuntimeOutboxPublisherStore(options.db),
    producer: eventProducer,
    batchSize: parseEnvironmentInteger(
      environment.HELIX_RUNTIME_OUTBOX_BATCH_SIZE,
      defaultOutboxBatchSize,
      'HELIX_RUNTIME_OUTBOX_BATCH_SIZE',
      maxBatchSize,
    ),
    retryDelayMs: parseEnvironmentInteger(
      environment.HELIX_RUNTIME_OUTBOX_RETRY_DELAY_MS,
      defaultOutboxRetryDelayMs,
      'HELIX_RUNTIME_OUTBOX_RETRY_DELAY_MS',
      maxDelayMs,
    ),
  });
  const leaseExpiryWorker = new LeaseExpiryWorker({
    scopeStore: new KyselyActiveProjectScopeStore(options.db),
    jobService: options.jobService,
    batchSize: parseEnvironmentInteger(
      environment.HELIX_RUNTIME_LEASE_BATCH_SIZE,
      defaultLeaseBatchSize,
      'HELIX_RUNTIME_LEASE_BATCH_SIZE',
      maxBatchSize,
    ),
    ...(options.onError === undefined ? {} : { onError: options.onError }),
  });
  const workflowMaintenanceWorker = options.workflowService === undefined
    ? undefined
    : new WorkflowMaintenanceWorker({
        scopeStore: new KyselyActiveProjectScopeStore(options.db),
        workflowService: options.workflowService,
        ...(options.onError === undefined ? {} : { onError: options.onError }),
      });

  return new RuntimeWorkerSupervisor({
    eventProducer,
    leaseExpiryWorker,
    outboxPublisher,
    leaseTiming: {
      pollIntervalMs: parseEnvironmentInteger(
        environment.HELIX_RUNTIME_LEASE_POLL_INTERVAL_MS,
        defaultLeasePollIntervalMs,
        'HELIX_RUNTIME_LEASE_POLL_INTERVAL_MS',
        maxDelayMs,
      ),
      idleBackoffMs: parseEnvironmentInteger(
        environment.HELIX_RUNTIME_LEASE_IDLE_BACKOFF_MS,
        defaultLeaseIdleBackoffMs,
        'HELIX_RUNTIME_LEASE_IDLE_BACKOFF_MS',
        maxDelayMs,
      ),
      errorBackoffMs: parseEnvironmentInteger(
        environment.HELIX_RUNTIME_LEASE_ERROR_BACKOFF_MS,
        defaultLeaseErrorBackoffMs,
        'HELIX_RUNTIME_LEASE_ERROR_BACKOFF_MS',
        maxDelayMs,
      ),
    },
    outboxTiming: {
      pollIntervalMs: parseEnvironmentInteger(
        environment.HELIX_RUNTIME_OUTBOX_POLL_INTERVAL_MS,
        defaultOutboxPollIntervalMs,
        'HELIX_RUNTIME_OUTBOX_POLL_INTERVAL_MS',
        maxDelayMs,
      ),
      idleBackoffMs: parseEnvironmentInteger(
        environment.HELIX_RUNTIME_OUTBOX_IDLE_BACKOFF_MS,
        defaultOutboxIdleBackoffMs,
        'HELIX_RUNTIME_OUTBOX_IDLE_BACKOFF_MS',
        maxDelayMs,
      ),
      errorBackoffMs: parseEnvironmentInteger(
        environment.HELIX_RUNTIME_OUTBOX_ERROR_BACKOFF_MS,
        defaultOutboxErrorBackoffMs,
        'HELIX_RUNTIME_OUTBOX_ERROR_BACKOFF_MS',
        maxDelayMs,
      ),
    },
    workflowTiming: {
      pollIntervalMs: parseEnvironmentInteger(
        environment.HELIX_RUNTIME_WORKFLOW_POLL_INTERVAL_MS,
        defaultWorkflowPollIntervalMs,
        'HELIX_RUNTIME_WORKFLOW_POLL_INTERVAL_MS',
        maxDelayMs,
      ),
      idleBackoffMs: parseEnvironmentInteger(
        environment.HELIX_RUNTIME_WORKFLOW_IDLE_BACKOFF_MS,
        defaultWorkflowIdleBackoffMs,
        'HELIX_RUNTIME_WORKFLOW_IDLE_BACKOFF_MS',
        maxDelayMs,
      ),
      errorBackoffMs: parseEnvironmentInteger(
        environment.HELIX_RUNTIME_WORKFLOW_ERROR_BACKOFF_MS,
        defaultWorkflowErrorBackoffMs,
        'HELIX_RUNTIME_WORKFLOW_ERROR_BACKOFF_MS',
        maxDelayMs,
      ),
    },
    ...(workflowMaintenanceWorker === undefined ? {} : { workflowMaintenanceWorker }),
    ...(options.onError === undefined ? {} : { onError: options.onError }),
  });
}

async function defaultSleep(durationMs: number, signal?: AbortSignal): Promise<void> {
  await delay(durationMs, undefined, { signal });
}

async function sleepWithoutThrowingOnAbort(
  sleep: RuntimeWorkerSleep,
  durationMs: number,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  try {
    await sleep(durationMs, signal);
    return !isAborted(signal);
  } catch (error) {
    if (isAborted(signal)) {
      return false;
    }

    throw error;
  }
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function normalizeLoopTiming(
  options: RuntimeWorkerLoopTiming,
  defaults: Required<RuntimeWorkerLoopTiming>,
): Required<RuntimeWorkerLoopTiming> {
  return {
    pollIntervalMs: normalizePositiveInteger(
      options.pollIntervalMs,
      defaults.pollIntervalMs,
      'pollIntervalMs',
      maxDelayMs,
    ),
    idleBackoffMs: normalizePositiveInteger(
      options.idleBackoffMs,
      defaults.idleBackoffMs,
      'idleBackoffMs',
      maxDelayMs,
    ),
    errorBackoffMs: normalizePositiveInteger(
      options.errorBackoffMs,
      defaults.errorBackoffMs,
      'errorBackoffMs',
      maxDelayMs,
    ),
  };
}

function normalizePositiveInteger(
  value: number | undefined,
  fallback: number,
  name: string,
  maximum: number,
): number {
  const normalized = value ?? fallback;

  if (!Number.isSafeInteger(normalized) || normalized <= 0 || normalized > maximum) {
    throw new Error(`${name} must be a positive integer no greater than ${String(maximum)}.`);
  }

  return normalized;
}

function parseEnvironmentInteger(
  value: string | undefined,
  fallback: number,
  name: string,
  maximum: number,
): number {
  return normalizePositiveInteger(value === undefined ? undefined : Number(value), fallback, name, maximum);
}

function recordOutboxResult(
  stats: {
    ticks: number;
    attempted: number;
    published: number;
    failed: number;
    errors: number;
  },
  result: RuntimeOutboxPublishResult,
): void {
  stats.ticks += 1;
  stats.attempted += result.attempted;
  stats.published += result.published;
  stats.failed += result.failed;
  stats.errors += result.failed;
}

function reportWorkerError(
  handler: RuntimeWorkerErrorHandler | undefined,
  failure: RuntimeWorkerError,
): void {
  try {
    handler?.(failure);
  } catch {
    // A logging/telemetry callback must never stop durable runtime maintenance.
  }
}
