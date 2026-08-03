import { describe, expect, it, vi } from 'vitest';
import type { ScheduleRecord, ScheduleTarget } from '@helix/contracts';

import type { JobService } from '../jobs/job-service.js';
import type { WorkflowService } from '../workflows/workflow-service.js';
import {
  InvalidScheduleTimezoneError,
  ScheduleExecutor,
  ScheduleTargetNotFoundError,
  buildFireIdempotencyKey,
  createScheduleServiceAuthContext,
  createScheduleTargetActivator,
  planScheduleOccurrences,
  runScheduleExecutorLoop,
  scheduleDefinitionFingerprint,
  type PlannedScheduleOccurrence,
  type ScheduleEvaluationCandidate,
  type ScheduleEvaluationRecord,
  type ScheduleExecutionStore,
  type ScheduleFireRecord,
} from './schedule-executor.js';

const tenantId = '01890f42-98c4-7cc3-8a5e-0c567f1d3a77';
const projectId = '01890f42-98c4-7cc3-9a5e-0c567f1d3a78';
const scheduleId = '01890f42-98c4-7cc3-aa5e-0c567f1d3a79';
const secondScheduleId = '01890f42-98c4-7cc3-aa5e-0c567f1d3a7a';
const workflowId = '01890f42-98c4-7cc3-aa5e-0c567f1d3a80';
const workflowVersionId = '01890f42-98c4-7cc3-aa5e-0c567f1d3a81';
const defaultFireIdempotencyKey = `schedule:job:${scheduleId}:2026-05-16T10:00:00.000Z`;

function jobSchedule(overrides: Partial<ScheduleRecord> = {}): ScheduleRecord {
  return {
    id: scheduleId,
    tenantId,
    projectId,
    name: 'Scheduled job',
    description: null,
    state: 'enabled',
    target: { type: 'job', request: { priority: 2, metadata: { source: 'scheduler' } } },
    mode: { type: 'delayed', runAt: '2026-05-16T10:00:00.000Z' },
    misfirePolicy: 'fire_once',
    fireIdempotencyKeyPrefix: 'schedule:job',
    metadata: {},
    createdAt: '2026-05-16T09:00:00.000Z',
    updatedAt: '2026-05-16T09:00:00.000Z',
    ...overrides,
  };
}

function workflowTarget(): ScheduleTarget {
  return {
    type: 'workflow',
    workflowId,
    request: { workflowVersionId },
  };
}

describe('schedule occurrence planning', () => {
  it('applies skip, fire_once, and catch_up to a delayed misfire', () => {
    const now = new Date('2026-05-16T10:10:00.000Z');

    expect(planScheduleOccurrences({
      schedule: jobSchedule({ misfirePolicy: 'skip' }),
      cursor: null,
      now,
      misfireGraceMs: 60_000,
    }).scheduledFor).toEqual([]);
    expect(planScheduleOccurrences({
      schedule: jobSchedule({ misfirePolicy: 'fire_once' }),
      cursor: null,
      now,
    }).scheduledFor).toEqual([new Date('2026-05-16T10:00:00.000Z')]);
    expect(planScheduleOccurrences({
      schedule: jobSchedule({ misfirePolicy: 'catch_up' }),
      cursor: null,
      now,
    }).scheduledFor).toEqual([new Date('2026-05-16T10:00:00.000Z')]);
  });

  it('bounds interval catch-up and advances from the last durable occurrence', () => {
    const schedule = jobSchedule({
      mode: { type: 'interval', everySeconds: 60 },
      misfirePolicy: 'catch_up',
      createdAt: '2026-05-16T10:00:00.000Z',
      updatedAt: '2026-05-16T10:00:00.000Z',
    });
    const firstPlan = planScheduleOccurrences({
      schedule,
      cursor: null,
      now: new Date('2026-05-16T10:05:00.000Z'),
      maxCatchUpFires: 2,
    });

    expect(firstPlan.scheduledFor).toEqual([
      new Date('2026-05-16T10:00:00.000Z'),
      new Date('2026-05-16T10:01:00.000Z'),
    ]);
    expect(firstPlan.evaluatedThrough).toEqual(new Date('2026-05-16T10:01:00.000Z'));

    const secondPlan = planScheduleOccurrences({
      schedule,
      cursor: {
        definitionFingerprint: firstPlan.definitionFingerprint,
        definitionUpdatedAt: new Date(schedule.updatedAt),
        evaluatedThrough: firstPlan.evaluatedThrough,
      },
      now: new Date('2026-05-16T10:05:00.000Z'),
      maxCatchUpFires: 2,
    });

    expect(secondPlan.scheduledFor).toEqual([
      new Date('2026-05-16T10:02:00.000Z'),
      new Date('2026-05-16T10:03:00.000Z'),
    ]);
  });

  it('coalesces interval misfires to the latest occurrence for fire_once', () => {
    const plan = planScheduleOccurrences({
      schedule: jobSchedule({
        mode: { type: 'interval', everySeconds: 60, startAt: '2026-05-16T10:00:00.000Z' },
        misfirePolicy: 'fire_once',
      }),
      cursor: null,
      now: new Date('2026-05-16T10:05:30.000Z'),
    });

    expect(plan.scheduledFor).toEqual([new Date('2026-05-16T10:05:00.000Z')]);
    expect(plan.evaluatedThrough).toEqual(new Date('2026-05-16T10:05:30.000Z'));
  });

  it('evaluates five-field cron in an IANA timezone', () => {
    const plan = planScheduleOccurrences({
      schedule: jobSchedule({
        mode: { type: 'cron', expression: '0 9 * * *', timezone: 'Europe/Berlin' },
        misfirePolicy: 'catch_up',
        createdAt: '2026-01-15T07:59:00.000Z',
      }),
      cursor: null,
      now: new Date('2026-01-15T08:01:00.000Z'),
    });

    expect(plan.scheduledFor).toEqual([new Date('2026-01-15T08:00:00.000Z')]);
  });

  it('represents both real instants of a repeated DST wall-clock minute', () => {
    const plan = planScheduleOccurrences({
      schedule: jobSchedule({
        mode: { type: 'cron', expression: '30 2 * * *', timezone: 'Europe/Berlin' },
        misfirePolicy: 'catch_up',
        createdAt: '2026-10-25T00:00:00.000Z',
      }),
      cursor: null,
      now: new Date('2026-10-25T02:00:00.000Z'),
    });

    expect(plan.scheduledFor).toEqual([
      new Date('2026-10-25T00:30:00.000Z'),
      new Date('2026-10-25T01:30:00.000Z'),
    ]);
  });

  it('supports lists, ranges, steps, and standard day-of-month/day-of-week OR semantics', () => {
    const plan = planScheduleOccurrences({
      schedule: jobSchedule({
        mode: { type: 'cron', expression: '*/15 9-10 13 * 1-5', timezone: 'UTC' },
        misfirePolicy: 'catch_up',
        createdAt: '2026-06-13T08:59:00.000Z',
      }),
      cursor: null,
      now: new Date('2026-06-13T09:31:00.000Z'),
    });

    // 13 June 2026 is a Saturday: the day-of-month arm still matches.
    expect(plan.scheduledFor).toEqual([
      new Date('2026-06-13T09:00:00.000Z'),
      new Date('2026-06-13T09:15:00.000Z'),
      new Date('2026-06-13T09:30:00.000Z'),
    ]);
  });

  it('rejects a non-IANA timezone without depending on the host timezone', () => {
    expect(() => planScheduleOccurrences({
      schedule: jobSchedule({
        mode: { type: 'cron', expression: '* * * * *', timezone: 'Mars/Olympus_Mons' },
      }),
      cursor: null,
      now: new Date('2026-05-16T10:00:00.000Z'),
    })).toThrow(InvalidScheduleTimezoneError);
  });

  it('limits lookback for stale cursors', () => {
    const schedule = jobSchedule({
      mode: { type: 'interval', everySeconds: 60, startAt: '2026-05-16T00:00:00.000Z' },
      misfirePolicy: 'catch_up',
    });
    const fingerprint = scheduleDefinitionFingerprint(schedule);
    const plan = planScheduleOccurrences({
      schedule,
      cursor: {
        definitionFingerprint: fingerprint,
        definitionUpdatedAt: new Date(schedule.updatedAt),
        evaluatedThrough: new Date('2026-05-16T00:00:00.000Z'),
      },
      now: new Date('2026-05-16T10:00:00.000Z'),
      maxCatchUpWindowMs: 5 * 60_000,
      maxCatchUpFires: 2,
    });

    expect(plan.scheduledFor).toEqual([
      new Date('2026-05-16T09:56:00.000Z'),
      new Date('2026-05-16T09:57:00.000Z'),
    ]);
  });
});

describe('schedule activation identity and idempotency', () => {
  it('builds stable <=255-character fire keys even for a maximum-length prefix', () => {
    const timestamp = new Date('2026-05-16T10:00:00.000Z');
    const key = buildFireIdempotencyKey('x'.repeat(255), scheduleId, timestamp);

    expect(key).toHaveLength(255);
    expect(key).toContain(scheduleId);
    expect(key).toBe(buildFireIdempotencyKey('x'.repeat(255), scheduleId, timestamp));
    expect(key).not.toBe(buildFireIdempotencyKey(`y${'x'.repeat(254)}`, scheduleId, timestamp));
    expect(key).not.toBe(buildFireIdempotencyKey('x'.repeat(255), secondScheduleId, timestamp));
  });

  it('uses a project-scoped service actor with only the target permission', () => {
    expect(createScheduleServiceAuthContext({ tenantId, projectId, target: jobSchedule().target })).toEqual({
      tenantId,
      projectId,
      principal: { type: 'service', id: 'helix-scheduler' },
      permissions: ['jobs:create'],
    });
    expect(createScheduleServiceAuthContext({ tenantId, projectId, target: workflowTarget() })).toMatchObject({
      permissions: ['workflows:start'],
    });
  });

  it('adapts JobService and WorkflowService while preserving scope and the fire key', async () => {
    const createJob = vi.fn<JobService['createJob']>();
    const startRun = vi.fn<WorkflowService['startRun']>();
    createJob.mockResolvedValue({
      job: {
        id: '01890f42-98c4-7cc3-aa5e-0c567f1d3a82',
        tenantId,
        projectId,
        state: 'queued',
        priority: 2,
        maxAttempts: 3,
        attemptCount: 0,
        readyAt: '2026-05-16T10:00:00.000Z',
        idempotencyKey: defaultFireIdempotencyKey,
        constraints: {},
        metadata: {},
        createdAt: '2026-05-16T10:00:00.000Z',
        updatedAt: '2026-05-16T10:00:00.000Z',
        finishedAt: null,
      },
      created: true,
      ready: true,
    });
    startRun.mockResolvedValue({
      run: {
        id: '01890f42-98c4-7cc3-aa5e-0c567f1d3a83',
        tenantId,
        projectId,
        workflowId,
        workflowVersionId,
        state: 'queued',
        idempotencyKey: defaultFireIdempotencyKey,
        createdAt: '2026-05-16T10:00:00.000Z',
        updatedAt: '2026-05-16T10:00:00.000Z',
      },
      created: true,
    });
    const activate = createScheduleTargetActivator({
      jobService: { createJob },
      workflowService: { startRun },
    });
    const jobFire = fireRecord({ target: jobSchedule().target });
    const workflowFire = fireRecord({ target: workflowTarget() });

    await activate({
      authContext: createScheduleServiceAuthContext(jobFire),
      fire: jobFire,
    });
    await activate({
      authContext: createScheduleServiceAuthContext(workflowFire),
      fire: workflowFire,
    });

    expect(createJob).toHaveBeenCalledWith(expect.objectContaining({ permissions: ['jobs:create'] }), {
      tenantId,
      projectId,
      idempotencyKey: jobFire.fireIdempotencyKey,
      request: jobFire.target.type === 'job' ? jobFire.target.request : undefined,
    });
    expect(startRun).toHaveBeenCalledWith(expect.objectContaining({ permissions: ['workflows:start'] }), {
      tenantId,
      projectId,
      workflowId,
      idempotencyKey: workflowFire.fireIdempotencyKey,
      request: workflowFire.target.type === 'workflow' ? workflowFire.target.request : undefined,
    });
  });

  it('turns a missing workflow into a retryable activation error', async () => {
    const createJob = vi.fn<JobService['createJob']>();
    const startRun = vi.fn<WorkflowService['startRun']>().mockResolvedValue(null);
    const activate = createScheduleTargetActivator({
      jobService: { createJob },
      workflowService: { startRun },
    });
    const fire = fireRecord({ target: workflowTarget() });

    await expect(activate({
      authContext: createScheduleServiceAuthContext(fire),
      fire,
    })).rejects.toBeInstanceOf(ScheduleTargetNotFoundError);
  });
});

describe('schedule executor', () => {
  it('durably enqueues, claims, and completes a target with one fire key', async () => {
    const store = new FakeScheduleExecutionStore([{
      schedule: jobSchedule(),
      cursor: null,
    }]);
    const activations: ScheduleFireRecord[] = [];
    let idSequence = 0;
    const executor = new ScheduleExecutor({
      store,
      claimOwner: 'scheduler-a',
      now: () => new Date('2026-05-16T10:10:00.000Z'),
      generateId: () => `01890f42-98c4-7cc3-aa5e-${String(++idSequence).padStart(12, '0')}`,
      activateTarget: async ({ fire, authContext }) => {
        expect(authContext.permissions).toEqual(['jobs:create']);
        activations.push(fire);
      },
    });

    const result = await executor.runOnce();

    expect(result).toMatchObject({
      schedulesEvaluated: 1,
      firesEnqueued: 1,
      firesClaimed: 1,
      firesCompleted: 1,
      lostClaims: 0,
    });
    expect(activations).toHaveLength(1);
    expect(store.fires[0]).toMatchObject({
      state: 'completed',
      attemptCount: 1,
      fireIdempotencyKey: defaultFireIdempotencyKey,
    });
  });

  it('enqueues both schedules when they share a prefix and occurrence time', async () => {
    const store = new FakeScheduleExecutionStore([
      { schedule: jobSchedule(), cursor: null },
      { schedule: jobSchedule({ id: secondScheduleId }), cursor: null },
    ]);
    let idSequence = 0;
    const executor = new ScheduleExecutor({
      store,
      claimOwner: 'scheduler-a',
      now: () => new Date('2026-05-16T10:10:00.000Z'),
      generateId: () => `01890f42-98c4-7cc3-aa5e-${String(++idSequence).padStart(12, '0')}`,
      activateTarget: async () => undefined,
    });

    const result = await executor.runOnce();

    expect(result).toMatchObject({
      schedulesEvaluated: 2,
      firesEnqueued: 2,
      firesClaimed: 2,
      firesCompleted: 2,
    });
    expect(store.fires.map((fire) => fire.fireIdempotencyKey)).toEqual([
      defaultFireIdempotencyKey,
      `schedule:job:${secondScheduleId}:2026-05-16T10:00:00.000Z`,
    ]);
  });

  it('retries with exponential backoff, then records a terminal failure', async () => {
    let now = new Date('2026-05-16T10:00:00.000Z');
    const store = new FakeScheduleExecutionStore();
    store.fires.push(fireRecord({ state: 'pending', attemptCount: 0, nextAttemptAt: now }));
    let idSequence = 0;
    const executor = new ScheduleExecutor({
      store,
      claimOwner: 'scheduler-a',
      maxAttempts: 2,
      retryBaseDelayMs: 1_000,
      retryMaxDelayMs: 10_000,
      now: () => now,
      generateId: () => `01890f42-98c4-7cc3-aa5e-${String(++idSequence).padStart(12, '0')}`,
      activateTarget: async () => {
        throw new Error('target unavailable');
      },
    });

    const first = await executor.runOnce();
    expect(first).toMatchObject({ firesRetrying: 1, firesFailed: 0 });
    expect(store.fires[0]).toMatchObject({
      state: 'retry_wait',
      attemptCount: 1,
      nextAttemptAt: new Date('2026-05-16T10:00:01.000Z'),
      lastError: 'target unavailable',
    });

    now = new Date('2026-05-16T10:00:01.000Z');
    const second = await executor.runOnce();
    expect(second).toMatchObject({ firesRetrying: 0, firesFailed: 1 });
    expect(store.fires[0]).toMatchObject({ state: 'failed', attemptCount: 2 });
  });

  it('reclaims an expired lease and safely repeats the same idempotency key after a crash', async () => {
    const now = new Date('2026-05-16T10:01:00.000Z');
    const store = new FakeScheduleExecutionStore();
    store.fires.push(fireRecord({
      state: 'claimed',
      attemptCount: 1,
      claimOwner: 'crashed-scheduler',
      claimToken: '01890f42-98c4-7cc3-aa5e-0c567f1d3a90',
      claimedAt: new Date('2026-05-16T09:59:00.000Z'),
      leaseExpiresAt: new Date('2026-05-16T10:00:00.000Z'),
      nextAttemptAt: new Date('2026-05-16T09:59:00.000Z'),
    }));
    const activatedKeys: string[] = [];
    const executor = new ScheduleExecutor({
      store,
      claimOwner: 'scheduler-b',
      now: () => now,
      generateId: () => '01890f42-98c4-7cc3-aa5e-0c567f1d3a91',
      activateTarget: async ({ fire }) => {
        activatedKeys.push(fire.fireIdempotencyKey);
      },
    });

    const result = await executor.runOnce();

    expect(result).toMatchObject({ firesClaimed: 1, firesCompleted: 1 });
    expect(activatedKeys).toEqual([defaultFireIdempotencyKey]);
    expect(store.fires[0]).toMatchObject({ state: 'completed', attemptCount: 2 });
  });

  it('isolates an invalid schedule definition and reports evaluation context', async () => {
    const errors: unknown[] = [];
    const store = new FakeScheduleExecutionStore([{
      schedule: jobSchedule({ mode: { type: 'cron', expression: '* * * * *', timezone: 'Invalid/Zone' } }),
      cursor: null,
    }]);
    const executor = new ScheduleExecutor({
      store,
      claimOwner: 'scheduler-a',
      now: () => new Date('2026-05-16T10:00:00.000Z'),
      activateTarget: async () => undefined,
      onError(error, context) {
        errors.push({ error, context });
      },
    });

    const result = await executor.runOnce();

    expect(result.scheduleEvaluationFailures).toBe(1);
    expect(errors).toEqual([
      expect.objectContaining({
        error: expect.any(InvalidScheduleTimezoneError),
        context: expect.objectContaining({ phase: 'schedule_evaluation', scheduleId }),
      }),
    ]);
  });

  it('stops its poll delay promptly when aborted', async () => {
    const controller = new AbortController();
    const runOnce = vi.fn(async () => ({
      schedulesEvaluated: 0,
      scheduleEvaluationFailures: 0,
      firesEnqueued: 0,
      firesClaimed: 0,
      firesCompleted: 0,
      firesRetrying: 0,
      firesFailed: 0,
      lostClaims: 0,
    }));

    await runScheduleExecutorLoop({ runOnce }, {
      signal: controller.signal,
      pollIntervalMs: 60_000,
      onIteration() {
        controller.abort();
      },
    });

    expect(runOnce).toHaveBeenCalledOnce();
  });
});

class FakeScheduleExecutionStore implements ScheduleExecutionStore {
  readonly fires: ScheduleFireRecord[] = [];
  private readonly candidates: ScheduleEvaluationCandidate[];

  constructor(candidates: ScheduleEvaluationCandidate[] = []) {
    this.candidates = candidates;
  }

  async listSchedulesForEvaluation(input: { readonly now: Date; readonly limit: number }): Promise<ScheduleEvaluationCandidate[]> {
    return this.candidates.slice(0, input.limit);
  }

  async recordScheduleEvaluation(input: ScheduleEvaluationRecord): Promise<{
    readonly accepted: boolean;
    readonly firesInserted: number;
  }> {
    let firesInserted = 0;
    for (const occurrence of input.occurrences) {
      if (this.fires.some((fire) => fire.fireIdempotencyKey === occurrence.fireIdempotencyKey)) continue;
      this.fires.push(fakeFireFromOccurrence(input, occurrence));
      firesInserted += 1;
    }
    return { accepted: true, firesInserted };
  }

  async claimDueFire(input: {
    readonly now: Date;
    readonly claimOwner: string;
    readonly claimToken: string;
    readonly leaseExpiresAt: Date;
  }): Promise<ScheduleFireRecord | null> {
    const index = this.fires.findIndex((fire) =>
      ((fire.state === 'pending' || fire.state === 'retry_wait') && fire.nextAttemptAt <= input.now)
      || (fire.state === 'claimed' && fire.leaseExpiresAt !== null && fire.leaseExpiresAt <= input.now));
    const fire = this.fires[index];
    if (index === -1 || fire === undefined) return null;

    const claimed: ScheduleFireRecord = {
      ...fire,
      state: 'claimed',
      attemptCount: fire.attemptCount + 1,
      claimOwner: input.claimOwner,
      claimToken: input.claimToken,
      claimedAt: input.now,
      leaseExpiresAt: input.leaseExpiresAt,
      updatedAt: input.now,
    };
    this.fires[index] = claimed;
    return claimed;
  }

  async completeFire(input: {
    readonly fireId: string;
    readonly claimToken: string;
    readonly completedAt: Date;
  }): Promise<boolean> {
    const index = this.fires.findIndex((fire) =>
      fire.id === input.fireId && fire.state === 'claimed' && fire.claimToken === input.claimToken);
    const fire = this.fires[index];
    if (index === -1 || fire === undefined) return false;

    this.fires[index] = {
      ...fire,
      state: 'completed',
      claimOwner: null,
      claimToken: null,
      claimedAt: null,
      leaseExpiresAt: null,
      completedAt: input.completedAt,
      lastError: null,
      updatedAt: input.completedAt,
    };
    return true;
  }

  async failFire(input: {
    readonly fireId: string;
    readonly claimToken: string;
    readonly attemptedAt: Date;
    readonly nextAttemptAt: Date | null;
    readonly errorMessage: string;
  }): Promise<boolean> {
    const index = this.fires.findIndex((fire) =>
      fire.id === input.fireId && fire.state === 'claimed' && fire.claimToken === input.claimToken);
    const fire = this.fires[index];
    if (index === -1 || fire === undefined) return false;

    this.fires[index] = {
      ...fire,
      state: input.nextAttemptAt === null ? 'failed' : 'retry_wait',
      nextAttemptAt: input.nextAttemptAt ?? input.attemptedAt,
      claimOwner: null,
      claimToken: null,
      claimedAt: null,
      leaseExpiresAt: null,
      failedAt: input.nextAttemptAt === null ? input.attemptedAt : null,
      lastError: input.errorMessage,
      updatedAt: input.attemptedAt,
    };
    return true;
  }
}

function fakeFireFromOccurrence(
  evaluation: ScheduleEvaluationRecord,
  occurrence: PlannedScheduleOccurrence,
): ScheduleFireRecord {
  return fireRecord({
    id: occurrence.id,
    scheduleId: evaluation.schedule.id,
    definitionFingerprint: evaluation.definitionFingerprint,
    scheduledFor: occurrence.scheduledFor,
    fireIdempotencyKey: occurrence.fireIdempotencyKey,
    target: occurrence.target,
    state: 'pending',
    attemptCount: 0,
    nextAttemptAt: evaluation.recordedAt,
    createdAt: evaluation.recordedAt,
    updatedAt: evaluation.recordedAt,
  });
}

function fireRecord(overrides: Partial<ScheduleFireRecord> = {}): ScheduleFireRecord {
  const timestamp = new Date('2026-05-16T10:00:00.000Z');
  return {
    id: '01890f42-98c4-7cc3-aa5e-0c567f1d3a89',
    tenantId,
    projectId,
    scheduleId,
    definitionFingerprint: scheduleDefinitionFingerprint(jobSchedule()),
    scheduledFor: timestamp,
    fireIdempotencyKey: defaultFireIdempotencyKey,
    target: jobSchedule().target,
    state: 'claimed',
    attemptCount: 1,
    nextAttemptAt: timestamp,
    claimOwner: 'scheduler-a',
    claimToken: '01890f42-98c4-7cc3-aa5e-0c567f1d3a88',
    claimedAt: timestamp,
    leaseExpiresAt: new Date('2026-05-16T10:01:00.000Z'),
    completedAt: null,
    failedAt: null,
    lastError: null,
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides,
  };
}
