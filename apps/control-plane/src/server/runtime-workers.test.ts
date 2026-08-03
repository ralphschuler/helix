import type { ExpiredLeaseResult, JobService } from '../features/jobs/job-service.js';
import { describe, expect, it } from 'vitest';

import {
  LeaseExpiryWorker,
  RuntimeWorkerSupervisor,
  WorkflowMaintenanceWorker,
  runLeaseExpiryLoop,
  runRuntimeOutboxLoop,
  runWorkflowMaintenanceLoop,
  type ManagedRuntimeEventProducer,
  type RuntimeWorkerError,
} from './runtime-workers.js';

const firstScope = { tenantId: 'tenant-1', projectId: 'project-1' };
const secondScope = { tenantId: 'tenant-2', projectId: 'project-2' };
const thirdScope = { tenantId: 'tenant-3', projectId: 'project-3' };

function expiredLeases(count: number): ExpiredLeaseResult[] {
  return Array.from(
    { length: count },
    () => null as unknown as ExpiredLeaseResult,
  );
}

describe('lease expiry worker', () => {
  it('sweeps every active scope and does not let one project starve later projects', async () => {
    const calls: Array<{ tenantId: string; projectId: string; limit?: number }> = [];
    const failures: RuntimeWorkerError[] = [];
    const jobService: Pick<JobService, 'expireLeases'> = {
      async expireLeases(input) {
        calls.push(input);

        if (input.projectId === secondScope.projectId) {
          throw new Error('project database timeout');
        }

        return expiredLeases(input.projectId === firstScope.projectId ? 2 : 1);
      },
    };
    const worker = new LeaseExpiryWorker({
      scopeStore: {
        async listActiveProjectScopes() {
          return [firstScope, secondScope, thirdScope];
        },
      },
      jobService,
      batchSize: 7,
      onError(failure) {
        failures.push(failure);
      },
    });

    await expect(worker.sweep()).resolves.toEqual({
      scopesVisited: 3,
      failedScopes: 1,
      expiredLeases: 3,
    });
    expect(calls).toEqual([
      { ...firstScope, limit: 7 },
      { ...secondScope, limit: 7 },
      { ...thirdScope, limit: 7 },
    ]);
    expect(failures).toMatchObject([
      {
        worker: 'lease-expiry',
        scope: secondScope,
        error: { message: 'project database timeout' },
      },
    ]);
  });

  it('polls quickly after work, backs off when idle or failed, and aborts sleep immediately', async () => {
    const controller = new AbortController();
    const sleeps: number[] = [];
    const failures: RuntimeWorkerError[] = [];
    let call = 0;
    const worker = new LeaseExpiryWorker({
      scopeStore: {
        async listActiveProjectScopes() {
          return [firstScope];
        },
      },
      jobService: {
        async expireLeases() {
          call += 1;
          if (call === 1) return expiredLeases(1);
          if (call === 2) return [];
          throw new Error('postgres unavailable');
        },
      },
      onError(failure) {
        failures.push(failure);
      },
    });

    const result = await runLeaseExpiryLoop({
      worker,
      signal: controller.signal,
      pollIntervalMs: 2,
      idleBackoffMs: 3,
      errorBackoffMs: 5,
      async sleep(durationMs) {
        sleeps.push(durationMs);
        if (sleeps.length === 3) controller.abort();
      },
    });

    expect(sleeps).toEqual([2, 3, 5]);
    expect(failures).toHaveLength(1);
    expect(result).toEqual({
      ticks: 3,
      scopesVisited: 3,
      failedScopes: 1,
      expiredLeases: 1,
      errors: 1,
      stopped: 'aborted',
    });
  });
});

describe('workflow maintenance worker', () => {
  it('wakes timers and recovers active runs with project-scoped service authentication', async () => {
    const calls: Array<{
      operation: 'timers' | 'recovery';
      scope: typeof firstScope;
      principalId: string;
      permissions: readonly string[];
    }> = [];
    const failures: RuntimeWorkerError[] = [];
    const worker = new WorkflowMaintenanceWorker({
      scopeStore: {
        async listActiveProjectScopes() {
          return [firstScope, secondScope, thirdScope];
        },
      },
      workflowService: {
        async wakeDueTimers(authContext, scope) {
          calls.push({
            operation: 'timers',
            scope,
            principalId: authContext.principal.id,
            permissions: authContext.permissions,
          });

          if (scope.projectId === secondScope.projectId) {
            throw new Error('workflow table unavailable');
          }

          return { completed: scope.projectId === firstScope.projectId ? 1 : 0 };
        },
        async recoverActiveRuns(authContext, scope) {
          calls.push({
            operation: 'recovery',
            scope,
            principalId: authContext.principal.id,
            permissions: authContext.permissions,
          });
          return scope.projectId === firstScope.projectId
            ? { inspected: 2, completed: 1, failed: 0 }
            : { inspected: 1, completed: 0, failed: 1 };
        },
      },
      onError(failure) {
        failures.push(failure);
      },
    });

    await expect(worker.sweep()).resolves.toEqual({
      scopesVisited: 3,
      failedScopes: 1,
      timersCompleted: 1,
      runsInspected: 3,
      runsCompleted: 1,
      runsFailed: 1,
    });
    expect(calls.map(({ operation, scope }) => ({ operation, scope }))).toEqual([
      { operation: 'timers', scope: firstScope },
      { operation: 'recovery', scope: firstScope },
      { operation: 'timers', scope: secondScope },
      { operation: 'timers', scope: thirdScope },
      { operation: 'recovery', scope: thirdScope },
    ]);
    expect(calls.every((call) =>
      call.principalId === 'workflow-runtime' && call.permissions.includes('workflows:start'),
    )).toBe(true);
    expect(failures).toMatchObject([
      {
        worker: 'workflow-maintenance',
        scope: secondScope,
        error: { message: 'workflow table unavailable' },
      },
    ]);
  });

  it('uses poll, idle, and error backoff and stops through AbortSignal', async () => {
    const controller = new AbortController();
    const sleeps: number[] = [];
    let tick = 0;
    const worker = new WorkflowMaintenanceWorker({
      scopeStore: {
        async listActiveProjectScopes() {
          return [firstScope];
        },
      },
      workflowService: {
        async wakeDueTimers() {
          tick += 1;
          if (tick === 3) throw new Error('postgres unavailable');
          return { completed: tick === 1 ? 1 : 0 };
        },
        async recoverActiveRuns() {
          return { inspected: 1, completed: 0, failed: 0 };
        },
      },
    });

    const result = await runWorkflowMaintenanceLoop({
      worker,
      signal: controller.signal,
      pollIntervalMs: 2,
      idleBackoffMs: 3,
      errorBackoffMs: 5,
      async sleep(durationMs) {
        sleeps.push(durationMs);
        if (sleeps.length === 3) controller.abort();
      },
    });

    expect(sleeps).toEqual([2, 3, 5]);
    expect(result).toEqual({
      ticks: 3,
      scopesVisited: 3,
      failedScopes: 1,
      timersCompleted: 1,
      runsInspected: 2,
      runsCompleted: 0,
      runsFailed: 0,
      errors: 1,
      stopped: 'aborted',
    });
  });
});

describe('runtime outbox loop', () => {
  it('uses poll, idle, and error backoff without losing publisher statistics', async () => {
    const controller = new AbortController();
    const sleeps: number[] = [];
    const failures: RuntimeWorkerError[] = [];
    let call = 0;
    const publisher = {
      async publishDue() {
        call += 1;
        if (call === 1) return { attempted: 2, published: 2, failed: 0 };
        if (call === 2) return { attempted: 0, published: 0, failed: 0 };
        if (call === 3) return { attempted: 1, published: 0, failed: 1 };
        throw new Error('outbox select failed');
      },
    };

    const result = await runRuntimeOutboxLoop({
      publisher,
      signal: controller.signal,
      pollIntervalMs: 2,
      idleBackoffMs: 3,
      errorBackoffMs: 5,
      async sleep(durationMs) {
        sleeps.push(durationMs);
        if (sleeps.length === 4) controller.abort();
      },
      onError(failure) {
        failures.push(failure);
      },
    });

    expect(sleeps).toEqual([2, 3, 5, 5]);
    expect(failures).toMatchObject([
      { worker: 'runtime-outbox', error: { message: 'outbox select failed' } },
    ]);
    expect(result).toEqual({
      ticks: 4,
      attempted: 3,
      published: 2,
      failed: 1,
      errors: 2,
      stopped: 'aborted',
    });
  });
});

class RecordingManagedProducer implements ManagedRuntimeEventProducer {
  connectCalls = 0;
  disconnectCalls = 0;
  connectFailure: Error | null = null;

  async connect(): Promise<void> {
    this.connectCalls += 1;

    if (this.connectFailure !== null) {
      throw this.connectFailure;
    }
  }

  async disconnect(): Promise<void> {
    this.disconnectCalls += 1;
  }

  async publish(): Promise<void> {
    return;
  }
}

describe('runtime worker supervisor', () => {
  it('connects once, starts configured loops, then aborts them before disconnecting', async () => {
    const producer = new RecordingManagedProducer();
    let scopeReads = 0;
    let workflowScopeReads = 0;
    let outboxReads = 0;
    const leaseExpiryWorker = new LeaseExpiryWorker({
      scopeStore: {
        async listActiveProjectScopes() {
          scopeReads += 1;
          return [];
        },
      },
      jobService: {
        async expireLeases() {
          return [];
        },
      },
    });
    const supervisor = new RuntimeWorkerSupervisor({
      eventProducer: producer,
      leaseExpiryWorker,
      workflowMaintenanceWorker: new WorkflowMaintenanceWorker({
        scopeStore: {
          async listActiveProjectScopes() {
            workflowScopeReads += 1;
            return [];
          },
        },
        workflowService: {
          async wakeDueTimers() {
            return { completed: 0 };
          },
          async recoverActiveRuns() {
            return { inspected: 0, completed: 0, failed: 0 };
          },
        },
      }),
      outboxPublisher: {
        async publishDue() {
          outboxReads += 1;
          return { attempted: 0, published: 0, failed: 0 };
        },
      },
    });

    await Promise.all([supervisor.start(), supervisor.start()]);
    await Promise.all([supervisor.stop(), supervisor.stop()]);

    expect(producer.connectCalls).toBe(1);
    expect(producer.disconnectCalls).toBe(1);
    expect(scopeReads).toBeGreaterThanOrEqual(1);
    expect(workflowScopeReads).toBeGreaterThanOrEqual(1);
    expect(outboxReads).toBeGreaterThanOrEqual(1);
  });

  it('keeps lease maintenance alive when Kafka is temporarily unavailable', async () => {
    const producer = new RecordingManagedProducer();
    producer.connectFailure = new Error('redpanda unavailable');
    const failures: RuntimeWorkerError[] = [];
    let scopeReads = 0;
    const supervisor = new RuntimeWorkerSupervisor({
      eventProducer: producer,
      leaseExpiryWorker: new LeaseExpiryWorker({
        scopeStore: {
          async listActiveProjectScopes() {
            scopeReads += 1;
            return [];
          },
        },
        jobService: {
          async expireLeases() {
            return [];
          },
        },
      }),
      outboxPublisher: {
        async publishDue() {
          return { attempted: 0, published: 0, failed: 0 };
        },
      },
      onError(failure) {
        failures.push(failure);
      },
    });

    await supervisor.start();
    await supervisor.stop();

    expect(scopeReads).toBeGreaterThanOrEqual(1);
    expect(failures).toMatchObject([
      { worker: 'runtime-outbox', error: { message: 'redpanda unavailable' } },
    ]);
  });
});
