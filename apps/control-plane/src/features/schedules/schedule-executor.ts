import { createHash } from 'node:crypto';

import { sql, type Kysely, type Selectable } from 'kysely';
import {
  scheduleMisfirePolicySchema,
  scheduleModeSchema,
  scheduleRecordSchema,
  scheduleTargetSchema,
  type AuthContext,
  type ScheduleMode,
  type ScheduleRecord,
  type ScheduleTarget,
  type TenantProjectScope,
} from '@helix/contracts';

import type {
  HelixDatabase,
  JsonObject,
  ScheduleFireState,
} from '../../db/schema.js';
import type { JobService } from '../jobs/job-service.js';
import { randomUuidV7LikeId } from '../iam/token-secrets.js';
import type { WorkflowService } from '../workflows/workflow-service.js';

const minuteMs = 60_000;
const dayMs = 86_400_000;
const maximumIdempotencyKeyLength = 255;
const defaultPollIntervalMs = 1_000;
const defaultScheduleBatchSize = 100;
const defaultFireBatchSize = 100;
const defaultMaxCatchUpFires = 25;
const defaultMaxCatchUpWindowMs = 7 * dayMs;
const defaultMisfireGraceMs = 60_000;
const defaultLeaseDurationMs = 30_000;
const defaultMaxAttempts = 8;
const defaultRetryBaseDelayMs = 1_000;
const defaultRetryMaxDelayMs = 5 * minuteMs;

export interface ScheduleExecutionCursor {
  readonly definitionFingerprint: string;
  readonly definitionUpdatedAt: Date;
  readonly evaluatedThrough: Date;
}

export interface ScheduleEvaluationCandidate {
  readonly schedule: ScheduleRecord;
  readonly cursor: ScheduleExecutionCursor | null;
}

export interface PlannedScheduleOccurrence {
  readonly id: string;
  readonly scheduledFor: Date;
  readonly fireIdempotencyKey: string;
  readonly target: ScheduleTarget;
}

export interface ScheduleEvaluationRecord {
  readonly schedule: ScheduleRecord;
  readonly previousDefinitionFingerprint: string | null;
  readonly definitionFingerprint: string;
  readonly evaluatedThrough: Date;
  readonly occurrences: readonly PlannedScheduleOccurrence[];
  readonly recordedAt: Date;
}

export interface ScheduleFireRecord extends TenantProjectScope {
  readonly id: string;
  readonly scheduleId: string;
  readonly definitionFingerprint: string;
  readonly scheduledFor: Date;
  readonly fireIdempotencyKey: string;
  readonly target: ScheduleTarget;
  readonly state: ScheduleFireState;
  readonly attemptCount: number;
  readonly nextAttemptAt: Date;
  readonly claimOwner: string | null;
  readonly claimToken: string | null;
  readonly claimedAt: Date | null;
  readonly leaseExpiresAt: Date | null;
  readonly completedAt: Date | null;
  readonly failedAt: Date | null;
  readonly lastError: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface ScheduleExecutionStore {
  listSchedulesForEvaluation(input: {
    readonly now: Date;
    readonly limit: number;
  }): Promise<ScheduleEvaluationCandidate[]>;
  recordScheduleEvaluation(input: ScheduleEvaluationRecord): Promise<{
    readonly accepted: boolean;
    readonly firesInserted: number;
  }>;
  claimDueFire(input: {
    readonly now: Date;
    readonly claimOwner: string;
    readonly claimToken: string;
    readonly leaseExpiresAt: Date;
  }): Promise<ScheduleFireRecord | null>;
  completeFire(input: {
    readonly fireId: string;
    readonly claimToken: string;
    readonly completedAt: Date;
  }): Promise<boolean>;
  failFire(input: {
    readonly fireId: string;
    readonly claimToken: string;
    readonly attemptedAt: Date;
    readonly nextAttemptAt: Date | null;
    readonly errorMessage: string;
  }): Promise<boolean>;
}

export interface ScheduleTargetActivationInput {
  readonly authContext: AuthContext;
  readonly fire: ScheduleFireRecord;
  readonly signal?: AbortSignal | undefined;
}

export type ScheduleTargetActivator = (
  input: ScheduleTargetActivationInput,
) => Promise<void>;

export interface ScheduleActivationServices {
  readonly jobService: Pick<JobService, 'createJob'>;
  readonly workflowService: Pick<WorkflowService, 'startRun'>;
}

export interface ScheduleExecutorErrorContext {
  readonly phase: 'schedule_evaluation' | 'target_activation';
  readonly scheduleId: string;
  readonly fireId?: string | undefined;
  readonly tenantId: string;
  readonly projectId: string;
}

export interface ScheduleExecutorOptions {
  readonly store: ScheduleExecutionStore;
  readonly activateTarget: ScheduleTargetActivator;
  readonly claimOwner: string;
  readonly serviceActorId?: string;
  readonly scheduleBatchSize?: number;
  readonly fireBatchSize?: number;
  readonly maxCatchUpFires?: number;
  readonly maxCatchUpWindowMs?: number;
  readonly misfireGraceMs?: number;
  readonly leaseDurationMs?: number;
  readonly maxAttempts?: number;
  readonly retryBaseDelayMs?: number;
  readonly retryMaxDelayMs?: number;
  readonly now?: () => Date;
  readonly generateId?: () => string;
  readonly onError?: ((error: unknown, context: ScheduleExecutorErrorContext) => void | Promise<void>) | undefined;
}

export interface ScheduleExecutorRunResult {
  readonly schedulesEvaluated: number;
  readonly scheduleEvaluationFailures: number;
  readonly firesEnqueued: number;
  readonly firesClaimed: number;
  readonly firesCompleted: number;
  readonly firesRetrying: number;
  readonly firesFailed: number;
  readonly lostClaims: number;
}

export interface ScheduleOccurrencePlan {
  readonly definitionFingerprint: string;
  readonly evaluatedThrough: Date;
  readonly scheduledFor: readonly Date[];
}

export interface PlanScheduleOccurrencesOptions {
  readonly schedule: ScheduleRecord;
  readonly cursor: ScheduleExecutionCursor | null;
  readonly now: Date;
  readonly maxCatchUpFires?: number;
  readonly maxCatchUpWindowMs?: number;
  readonly misfireGraceMs?: number;
}

export class ScheduleTargetNotFoundError extends Error {
  constructor(targetType: ScheduleTarget['type']) {
    super(`The ${targetType} schedule target could not be activated.`);
    this.name = 'ScheduleTargetNotFoundError';
  }
}

export class InvalidScheduleTimezoneError extends Error {
  constructor(timezone: string) {
    super(`Invalid IANA schedule timezone: ${timezone}`);
    this.name = 'InvalidScheduleTimezoneError';
  }
}

export class ScheduleExecutor {
  private readonly store: ScheduleExecutionStore;
  private readonly activateTarget: ScheduleTargetActivator;
  private readonly claimOwner: string;
  private readonly serviceActorId: string;
  private readonly scheduleBatchSize: number;
  private readonly fireBatchSize: number;
  private readonly maxCatchUpFires: number;
  private readonly maxCatchUpWindowMs: number;
  private readonly misfireGraceMs: number;
  private readonly leaseDurationMs: number;
  private readonly maxAttempts: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryMaxDelayMs: number;
  private readonly now: () => Date;
  private readonly generateId: () => string;
  private readonly onError: ScheduleExecutorOptions['onError'];

  constructor(options: ScheduleExecutorOptions) {
    this.store = options.store;
    this.activateTarget = options.activateTarget;
    this.claimOwner = assertNonBlank(options.claimOwner, 'claimOwner');
    this.serviceActorId = assertNonBlank(options.serviceActorId ?? 'helix-scheduler', 'serviceActorId');
    this.scheduleBatchSize = positiveInteger(options.scheduleBatchSize ?? defaultScheduleBatchSize, 'scheduleBatchSize');
    this.fireBatchSize = positiveInteger(options.fireBatchSize ?? defaultFireBatchSize, 'fireBatchSize');
    this.maxCatchUpFires = positiveInteger(options.maxCatchUpFires ?? defaultMaxCatchUpFires, 'maxCatchUpFires');
    this.maxCatchUpWindowMs = positiveInteger(
      options.maxCatchUpWindowMs ?? defaultMaxCatchUpWindowMs,
      'maxCatchUpWindowMs',
    );
    this.misfireGraceMs = nonNegativeInteger(options.misfireGraceMs ?? defaultMisfireGraceMs, 'misfireGraceMs');
    this.leaseDurationMs = positiveInteger(options.leaseDurationMs ?? defaultLeaseDurationMs, 'leaseDurationMs');
    this.maxAttempts = positiveInteger(options.maxAttempts ?? defaultMaxAttempts, 'maxAttempts');
    this.retryBaseDelayMs = positiveInteger(
      options.retryBaseDelayMs ?? defaultRetryBaseDelayMs,
      'retryBaseDelayMs',
    );
    this.retryMaxDelayMs = positiveInteger(
      options.retryMaxDelayMs ?? defaultRetryMaxDelayMs,
      'retryMaxDelayMs',
    );
    this.now = options.now ?? (() => new Date());
    this.generateId = options.generateId ?? (() => randomUuidV7LikeId(this.now()));
    this.onError = options.onError;

    if (this.retryMaxDelayMs < this.retryBaseDelayMs) {
      throw new Error('retryMaxDelayMs must be greater than or equal to retryBaseDelayMs.');
    }
  }

  async runOnce(signal?: AbortSignal): Promise<ScheduleExecutorRunResult> {
    const counters = mutableRunResult();
    if (isAborted(signal)) return counters;

    const evaluationNow = this.now();
    const candidates = await this.store.listSchedulesForEvaluation({
      now: evaluationNow,
      limit: this.scheduleBatchSize,
    });

    for (const candidate of candidates) {
      if (isAborted(signal)) break;

      try {
        const plan = planScheduleOccurrences({
          schedule: candidate.schedule,
          cursor: candidate.cursor,
          now: evaluationNow,
          maxCatchUpFires: this.maxCatchUpFires,
          maxCatchUpWindowMs: this.maxCatchUpWindowMs,
          misfireGraceMs: this.misfireGraceMs,
        });
        const persistence = await this.store.recordScheduleEvaluation({
          schedule: candidate.schedule,
          previousDefinitionFingerprint: candidate.cursor?.definitionFingerprint ?? null,
          definitionFingerprint: plan.definitionFingerprint,
          evaluatedThrough: plan.evaluatedThrough,
          occurrences: plan.scheduledFor.map((scheduledFor) => ({
            id: this.generateId(),
            scheduledFor,
            fireIdempotencyKey: buildFireIdempotencyKey(
              candidate.schedule.fireIdempotencyKeyPrefix,
              candidate.schedule.id,
              scheduledFor,
            ),
            target: cloneJson(candidate.schedule.target),
          })),
          recordedAt: this.now(),
        });

        if (persistence.accepted) {
          counters.schedulesEvaluated += 1;
          counters.firesEnqueued += persistence.firesInserted;
        }
      } catch (error) {
        counters.scheduleEvaluationFailures += 1;
        await this.notifyError(error, {
          phase: 'schedule_evaluation',
          tenantId: candidate.schedule.tenantId,
          projectId: candidate.schedule.projectId,
          scheduleId: candidate.schedule.id,
        });
      }
    }

    for (let index = 0; index < this.fireBatchSize; index += 1) {
      if (isAborted(signal)) break;

      const claimedAt = this.now();
      const claimToken = this.generateId();
      const fire = await this.store.claimDueFire({
        now: claimedAt,
        claimOwner: this.claimOwner,
        claimToken,
        leaseExpiresAt: new Date(claimedAt.getTime() + this.leaseDurationMs),
      });

      if (fire === null) break;
      counters.firesClaimed += 1;

      const authContext = createScheduleServiceAuthContext(fire, this.serviceActorId);

      try {
        await this.activateTarget({ authContext, fire, signal });
        const completed = await this.store.completeFire({
          fireId: fire.id,
          claimToken,
          completedAt: this.now(),
        });

        if (completed) counters.firesCompleted += 1;
        else counters.lostClaims += 1;
      } catch (error) {
        const attemptedAt = this.now();
        const finalFailure = fire.attemptCount >= this.maxAttempts;
        const nextAttemptAt = finalFailure
          ? null
          : new Date(attemptedAt.getTime() + this.retryDelayMs(fire.attemptCount));
        const failed = await this.store.failFire({
          fireId: fire.id,
          claimToken,
          attemptedAt,
          nextAttemptAt,
          errorMessage: errorMessage(error),
        });

        if (!failed) counters.lostClaims += 1;
        else if (finalFailure) counters.firesFailed += 1;
        else counters.firesRetrying += 1;

        await this.notifyError(error, {
          phase: 'target_activation',
          tenantId: fire.tenantId,
          projectId: fire.projectId,
          scheduleId: fire.scheduleId,
          fireId: fire.id,
        });
      }
    }

    return counters;
  }

  private retryDelayMs(attemptCount: number): number {
    const exponent = Math.min(Math.max(attemptCount - 1, 0), 30);
    return Math.min(this.retryBaseDelayMs * 2 ** exponent, this.retryMaxDelayMs);
  }

  private async notifyError(error: unknown, context: ScheduleExecutorErrorContext): Promise<void> {
    await this.onError?.(error, context);
  }
}

export interface RunScheduleExecutorLoopOptions {
  readonly signal: AbortSignal;
  readonly pollIntervalMs?: number;
  readonly onIteration?: ((result: ScheduleExecutorRunResult) => void | Promise<void>) | undefined;
  readonly onError?: ((error: unknown) => void | Promise<void>) | undefined;
}

export async function runScheduleExecutorLoop(
  executor: Pick<ScheduleExecutor, 'runOnce'>,
  options: RunScheduleExecutorLoopOptions,
): Promise<void> {
  const pollIntervalMs = positiveInteger(options.pollIntervalMs ?? defaultPollIntervalMs, 'pollIntervalMs');

  while (!options.signal.aborted) {
    try {
      const result = await executor.runOnce(options.signal);
      await options.onIteration?.(result);
    } catch (error) {
      await options.onError?.(error);
    }

    if (options.signal.aborted) return;
    await abortableDelay(pollIntervalMs, options.signal);
  }
}

export function createScheduleTargetActivator(
  services: ScheduleActivationServices,
): ScheduleTargetActivator {
  return async ({ authContext, fire }) => {
    if (fire.target.type === 'job') {
      await services.jobService.createJob(authContext, {
        tenantId: fire.tenantId,
        projectId: fire.projectId,
        idempotencyKey: fire.fireIdempotencyKey,
        request: fire.target.request,
      });
      return;
    }

    const result = await services.workflowService.startRun(authContext, {
      tenantId: fire.tenantId,
      projectId: fire.projectId,
      workflowId: fire.target.workflowId,
      idempotencyKey: fire.fireIdempotencyKey,
      request: fire.target.request,
    });

    if (result === null) {
      throw new ScheduleTargetNotFoundError('workflow');
    }
  };
}

export function createScheduleServiceAuthContext(
  scope: TenantProjectScope & { readonly target: ScheduleTarget },
  serviceActorId = 'helix-scheduler',
): AuthContext {
  return {
    tenantId: scope.tenantId,
    projectId: scope.projectId,
    principal: { type: 'service', id: assertNonBlank(serviceActorId, 'serviceActorId') },
    permissions: [scope.target.type === 'job' ? 'jobs:create' : 'workflows:start'],
  };
}

export function planScheduleOccurrences(options: PlanScheduleOccurrencesOptions): ScheduleOccurrencePlan {
  const maxCatchUpFires = positiveInteger(
    options.maxCatchUpFires ?? defaultMaxCatchUpFires,
    'maxCatchUpFires',
  );
  const maxCatchUpWindowMs = positiveInteger(
    options.maxCatchUpWindowMs ?? defaultMaxCatchUpWindowMs,
    'maxCatchUpWindowMs',
  );
  const misfireGraceMs = nonNegativeInteger(
    options.misfireGraceMs ?? defaultMisfireGraceMs,
    'misfireGraceMs',
  );
  const definitionFingerprint = scheduleDefinitionFingerprint(options.schedule);
  const cursorMatches = options.cursor?.definitionFingerprint === definitionFingerprint;
  const initialBoundary = initialEvaluationBoundary(options.schedule);
  const cursorBoundary = cursorMatches
    ? options.cursor.evaluatedThrough
    : initialBoundary;
  const boundedBoundary = new Date(
    Math.max(cursorBoundary.getTime(), options.now.getTime() - maxCatchUpWindowMs),
  );

  if (boundedBoundary.getTime() >= options.now.getTime()) {
    return { definitionFingerprint, evaluatedThrough: options.now, scheduledFor: [] };
  }

  if (options.schedule.misfirePolicy === 'catch_up') {
    const occurrences = findOccurrences(
      options.schedule,
      boundedBoundary,
      options.now,
      maxCatchUpFires + 1,
    );
    const truncated = occurrences.length > maxCatchUpFires;
    const selected = truncated ? occurrences.slice(0, maxCatchUpFires) : occurrences;
    const finalOccurrence = selected[selected.length - 1];

    return {
      definitionFingerprint,
      evaluatedThrough: truncated && finalOccurrence !== undefined ? finalOccurrence : options.now,
      scheduledFor: selected,
    };
  }

  const latest = findLatestOccurrence(options.schedule, boundedBoundary, options.now);

  if (latest === undefined) {
    return { definitionFingerprint, evaluatedThrough: options.now, scheduledFor: [] };
  }

  if (
    options.schedule.misfirePolicy === 'skip'
    && latest.getTime() < options.now.getTime() - misfireGraceMs
  ) {
    return { definitionFingerprint, evaluatedThrough: options.now, scheduledFor: [] };
  }

  return {
    definitionFingerprint,
    evaluatedThrough: options.now,
    scheduledFor: [latest],
  };
}

export function scheduleDefinitionFingerprint(
  schedule: Pick<
    ScheduleRecord,
    'target' | 'mode' | 'misfirePolicy' | 'fireIdempotencyKeyPrefix'
  >,
): string {
  return createHash('sha256')
    .update(stableStringify({
      target: schedule.target,
      mode: schedule.mode,
      misfirePolicy: schedule.misfirePolicy,
      fireIdempotencyKeyPrefix: schedule.fireIdempotencyKeyPrefix,
    }))
    .digest('hex');
}

export function buildFireIdempotencyKey(
  prefix: string,
  scheduleId: string,
  scheduledFor: Date,
): string {
  const timestamp = scheduledFor.toISOString();
  const directKey = `${prefix}:${scheduleId}:${timestamp}`;

  if (directKey.length <= maximumIdempotencyKeyLength) return directKey;

  const prefixHash = createHash('sha256').update(prefix).digest('hex');
  const preservedPrefixLength = maximumIdempotencyKeyLength
    - prefixHash.length
    - scheduleId.length
    - timestamp.length
    - 3;
  return `${prefix.slice(0, preservedPrefixLength)}:${prefixHash}:${scheduleId}:${timestamp}`;
}

export class KyselyScheduleExecutionStore implements ScheduleExecutionStore {
  constructor(private readonly db: Kysely<HelixDatabase>) {}

  async listSchedulesForEvaluation(input: {
    readonly now: Date;
    readonly limit: number;
  }): Promise<ScheduleEvaluationCandidate[]> {
    const rows = await this.db
      .selectFrom('schedules')
      .leftJoin('schedule_execution_cursors as cursor', (join) =>
        join
          .onRef('cursor.tenant_id', '=', 'schedules.tenant_id')
          .onRef('cursor.project_id', '=', 'schedules.project_id')
          .onRef('cursor.schedule_id', '=', 'schedules.id'),
      )
      .selectAll('schedules')
      .select([
        'cursor.definition_fingerprint_sha256 as cursor_definition_fingerprint',
        'cursor.definition_updated_at as cursor_definition_updated_at',
        'cursor.evaluated_through as cursor_evaluated_through',
      ])
      .where('schedules.state', '=', 'enabled')
      .where('schedules.deleted_at', 'is', null)
      .orderBy(sql`coalesce(cursor.evaluated_through, '-infinity'::timestamptz)`, 'asc')
      .orderBy('schedules.tenant_id', 'asc')
      .orderBy('schedules.project_id', 'asc')
      .orderBy('schedules.id', 'asc')
      .limit(input.limit)
      .execute();

    return rows.map((row) => ({
      schedule: toScheduleRecord(row),
      cursor: row.cursor_definition_fingerprint === null
        ? null
        : {
            definitionFingerprint: row.cursor_definition_fingerprint,
            definitionUpdatedAt: toDate(row.cursor_definition_updated_at),
            evaluatedThrough: toDate(row.cursor_evaluated_through),
          },
    }));
  }

  async recordScheduleEvaluation(input: ScheduleEvaluationRecord): Promise<{
    readonly accepted: boolean;
    readonly firesInserted: number;
  }> {
    return this.db.transaction().execute(async (transaction) => {
      const lockedRow = await transaction
        .selectFrom('schedules')
        .selectAll()
        .where('tenant_id', '=', input.schedule.tenantId)
        .where('project_id', '=', input.schedule.projectId)
        .where('id', '=', input.schedule.id)
        .where('deleted_at', 'is', null)
        .forUpdate()
        .executeTakeFirst();

      if (lockedRow === undefined || lockedRow.state !== 'enabled') {
        return { accepted: false, firesInserted: 0 };
      }

      const currentSchedule = toScheduleRecord(lockedRow);
      if (scheduleDefinitionFingerprint(currentSchedule) !== input.definitionFingerprint) {
        return { accepted: false, firesInserted: 0 };
      }

      const currentCursor = await transaction
        .selectFrom('schedule_execution_cursors')
        .selectAll()
        .where('tenant_id', '=', input.schedule.tenantId)
        .where('project_id', '=', input.schedule.projectId)
        .where('schedule_id', '=', input.schedule.id)
        .executeTakeFirst();

      if (
        currentCursor !== undefined
        && currentCursor.definition_fingerprint_sha256 !== input.definitionFingerprint
      ) {
        await transaction
          .updateTable('schedule_fires')
          .set({
            state: 'superseded',
            claim_owner: null,
            claim_token: null,
            claimed_at: null,
            lease_expires_at: null,
            updated_at: input.recordedAt,
          })
          .where('tenant_id', '=', input.schedule.tenantId)
          .where('project_id', '=', input.schedule.projectId)
          .where('schedule_id', '=', input.schedule.id)
          .where('definition_fingerprint_sha256', '!=', input.definitionFingerprint)
          .where('state', 'in', ['pending', 'retry_wait', 'claimed'])
          .execute();
      }

      let firesInserted = 0;
      for (const occurrence of input.occurrences) {
        const inserted = await transaction
          .insertInto('schedule_fires')
          .values({
            id: occurrence.id,
            tenant_id: input.schedule.tenantId,
            project_id: input.schedule.projectId,
            schedule_id: input.schedule.id,
            definition_fingerprint_sha256: input.definitionFingerprint,
            scheduled_for: occurrence.scheduledFor,
            fire_idempotency_key: occurrence.fireIdempotencyKey,
            target_json: cloneJson(occurrence.target) as JsonObject,
            state: 'pending',
            attempt_count: 0,
            next_attempt_at: input.recordedAt,
            created_at: input.recordedAt,
            updated_at: input.recordedAt,
          })
          .onConflict((conflict) =>
            conflict
              .columns(['tenant_id', 'project_id', 'fire_idempotency_key'])
              .doNothing(),
          )
          .returning('id')
          .executeTakeFirst();
        if (inserted !== undefined) firesInserted += 1;
      }

      const cursorCanAdvance = currentCursor?.definition_fingerprint_sha256 === input.definitionFingerprint;
      const evaluatedThrough = cursorCanAdvance
        ? new Date(Math.max(toDate(currentCursor.evaluated_through).getTime(), input.evaluatedThrough.getTime()))
        : input.evaluatedThrough;

      await transaction
        .insertInto('schedule_execution_cursors')
        .values({
          tenant_id: input.schedule.tenantId,
          project_id: input.schedule.projectId,
          schedule_id: input.schedule.id,
          definition_fingerprint_sha256: input.definitionFingerprint,
          definition_updated_at: currentSchedule.updatedAt,
          evaluated_through: evaluatedThrough,
          created_at: input.recordedAt,
          updated_at: input.recordedAt,
        })
        .onConflict((conflict) =>
          conflict
            .columns(['tenant_id', 'project_id', 'schedule_id'])
            .doUpdateSet({
              definition_fingerprint_sha256: input.definitionFingerprint,
              definition_updated_at: currentSchedule.updatedAt,
              evaluated_through: evaluatedThrough,
              updated_at: input.recordedAt,
            }),
        )
        .execute();

      return { accepted: true, firesInserted };
    });
  }

  async claimDueFire(input: {
    readonly now: Date;
    readonly claimOwner: string;
    readonly claimToken: string;
    readonly leaseExpiresAt: Date;
  }): Promise<ScheduleFireRecord | null> {
    return this.db.transaction().execute(async (transaction) => {
      while (true) {
        const candidate = await transaction
          .selectFrom('schedule_fires')
          .innerJoin('schedule_execution_cursors as cursor', (join) =>
            join
              .onRef('cursor.tenant_id', '=', 'schedule_fires.tenant_id')
              .onRef('cursor.project_id', '=', 'schedule_fires.project_id')
              .onRef('cursor.schedule_id', '=', 'schedule_fires.schedule_id')
              .onRef(
                'cursor.definition_fingerprint_sha256',
                '=',
                'schedule_fires.definition_fingerprint_sha256',
              ),
          )
          .innerJoin('schedules', (join) =>
            join
              .onRef('schedules.tenant_id', '=', 'schedule_fires.tenant_id')
              .onRef('schedules.project_id', '=', 'schedule_fires.project_id')
              .onRef('schedules.id', '=', 'schedule_fires.schedule_id'),
          )
          .selectAll('schedule_fires')
          .select([
            'schedules.target_json as current_schedule_target_json',
            'schedules.mode_json as current_schedule_mode_json',
            'schedules.misfire_policy as current_schedule_misfire_policy',
            'schedules.fire_idempotency_key_prefix as current_schedule_fire_key_prefix',
          ])
          .where('schedules.state', '=', 'enabled')
          .where('schedules.deleted_at', 'is', null)
          .where((expression) =>
            expression.or([
              expression.and([
                expression('schedule_fires.state', 'in', ['pending', 'retry_wait']),
                expression('schedule_fires.next_attempt_at', '<=', input.now),
              ]),
              expression.and([
                expression('schedule_fires.state', '=', 'claimed'),
                expression('schedule_fires.lease_expires_at', '<=', input.now),
              ]),
            ]),
          )
          .orderBy('schedule_fires.next_attempt_at', 'asc')
          .orderBy('schedule_fires.scheduled_for', 'asc')
          .orderBy('schedule_fires.id', 'asc')
          .forUpdate()
          .skipLocked()
          .executeTakeFirst();

        if (candidate === undefined) return null;

        const currentDefinitionFingerprint = scheduleDefinitionFingerprint({
          target: scheduleTargetSchema.parse(candidate.current_schedule_target_json),
          mode: scheduleModeSchema.parse(candidate.current_schedule_mode_json),
          misfirePolicy: scheduleMisfirePolicySchema.parse(
            candidate.current_schedule_misfire_policy,
          ),
          fireIdempotencyKeyPrefix: candidate.current_schedule_fire_key_prefix,
        });

        if (candidate.definition_fingerprint_sha256 !== currentDefinitionFingerprint) {
          await transaction
            .updateTable('schedule_fires')
            .set({
              state: 'superseded',
              claim_owner: null,
              claim_token: null,
              claimed_at: null,
              lease_expires_at: null,
              updated_at: input.now,
            })
            .where('tenant_id', '=', candidate.tenant_id)
            .where('project_id', '=', candidate.project_id)
            .where('schedule_id', '=', candidate.schedule_id)
            .where('definition_fingerprint_sha256', '!=', currentDefinitionFingerprint)
            .where('state', 'in', ['pending', 'retry_wait', 'claimed'])
            .execute();
          continue;
        }

        const claimed = await transaction
          .updateTable('schedule_fires')
          .set({
            state: 'claimed',
            attempt_count: sql<number>`attempt_count + 1`,
            claim_owner: input.claimOwner,
            claim_token: input.claimToken,
            claimed_at: input.now,
            lease_expires_at: input.leaseExpiresAt,
            updated_at: input.now,
          })
          .where('id', '=', candidate.id)
          .where('definition_fingerprint_sha256', '=', currentDefinitionFingerprint)
          .where((expression) =>
            expression.or([
              expression('state', 'in', ['pending', 'retry_wait']),
              expression.and([
                expression('state', '=', 'claimed'),
                expression('lease_expires_at', '<=', input.now),
              ]),
            ]),
          )
          .returningAll()
          .executeTakeFirst();

        if (claimed === undefined) {
          continue;
        }

        return toScheduleFireRecord(claimed);
      }
    });
  }

  async completeFire(input: {
    readonly fireId: string;
    readonly claimToken: string;
    readonly completedAt: Date;
  }): Promise<boolean> {
    const completed = await this.db
      .updateTable('schedule_fires')
      .set({
        state: 'completed',
        claim_owner: null,
        claim_token: null,
        claimed_at: null,
        lease_expires_at: null,
        completed_at: input.completedAt,
        last_error: null,
        updated_at: input.completedAt,
      })
      .where('id', '=', input.fireId)
      .where('state', '=', 'claimed')
      .where('claim_token', '=', input.claimToken)
      .returning('id')
      .executeTakeFirst();

    return completed !== undefined;
  }

  async failFire(input: {
    readonly fireId: string;
    readonly claimToken: string;
    readonly attemptedAt: Date;
    readonly nextAttemptAt: Date | null;
    readonly errorMessage: string;
  }): Promise<boolean> {
    const finalFailure = input.nextAttemptAt === null;
    const failed = await this.db
      .updateTable('schedule_fires')
      .set({
        state: finalFailure ? 'failed' : 'retry_wait',
        next_attempt_at: input.nextAttemptAt ?? input.attemptedAt,
        claim_owner: null,
        claim_token: null,
        claimed_at: null,
        lease_expires_at: null,
        failed_at: finalFailure ? input.attemptedAt : null,
        last_error: input.errorMessage.slice(0, 4_096),
        updated_at: input.attemptedAt,
      })
      .where('id', '=', input.fireId)
      .where('state', '=', 'claimed')
      .where('claim_token', '=', input.claimToken)
      .returning('id')
      .executeTakeFirst();

    return failed !== undefined;
  }
}

function findOccurrences(
  schedule: ScheduleRecord,
  after: Date,
  through: Date,
  limit: number,
): Date[] {
  const { mode } = schedule;
  if (mode.type === 'delayed') {
    const runAt = new Date(mode.runAt);
    return runAt > after && runAt <= through ? [runAt] : [];
  }

  if (mode.type === 'interval') {
    return findIntervalOccurrences(mode, schedule.createdAt, after, through, limit);
  }

  return findCronOccurrences(mode, after, through, limit);
}

function findLatestOccurrence(
  schedule: ScheduleRecord,
  after: Date,
  through: Date,
): Date | undefined {
  const { mode } = schedule;

  if (mode.type === 'delayed') {
    const runAt = new Date(mode.runAt);
    return runAt > after && runAt <= through ? runAt : undefined;
  }

  if (mode.type === 'interval') {
    const intervalMs = mode.everySeconds * 1_000;
    const anchor = Date.parse(mode.startAt ?? schedule.createdAt);
    const end = mode.endAt === undefined
      ? through.getTime()
      : Math.min(through.getTime(), Date.parse(mode.endAt));
    const finalIndex = Math.floor((end - anchor) / intervalMs);
    const finalTimestamp = anchor + finalIndex * intervalMs;
    return finalIndex >= 0 && finalTimestamp > after.getTime()
      ? new Date(finalTimestamp)
      : undefined;
  }

  const occurrences = findCronOccurrences(mode, after, through, Number.POSITIVE_INFINITY, true);
  return occurrences[0];
}

function findIntervalOccurrences(
  mode: Extract<ScheduleMode, { readonly type: 'interval' }>,
  scheduleCreatedAt: string,
  after: Date,
  through: Date,
  limit: number,
): Date[] {
  const intervalMs = mode.everySeconds * 1_000;
  const anchor = new Date(mode.startAt ?? scheduleCreatedAt).getTime();
  const end = mode.endAt === undefined
    ? through.getTime()
    : Math.min(through.getTime(), Date.parse(mode.endAt));
  const firstIndex = Math.max(0, Math.floor((after.getTime() - anchor) / intervalMs) + 1);
  const lastIndex = Math.floor((end - anchor) / intervalMs);

  if (lastIndex < firstIndex) return [];

  const occurrenceCount = Math.min(lastIndex - firstIndex + 1, limit);
  return Array.from({ length: occurrenceCount }, (_, offset) =>
    new Date(anchor + (firstIndex + offset) * intervalMs));
}

function findCronOccurrences(
  mode: Extract<ScheduleMode, { readonly type: 'cron' }>,
  after: Date,
  through: Date,
  limit: number,
  keepLatestOnly = false,
): Date[] {
  const cron = parseCronExpression(mode.expression);
  const formatter = createCronFormatter(mode.timezone);
  const firstMinute = Math.floor(after.getTime() / minuteMs) * minuteMs + minuteMs;
  const finalMinute = Math.floor(through.getTime() / minuteMs) * minuteMs;
  const occurrences: Date[] = [];

  for (let timestamp = firstMinute; timestamp <= finalMinute; timestamp += minuteMs) {
    const candidate = new Date(timestamp);
    if (matchesCron(cron, localCronParts(formatter, candidate))) {
      if (keepLatestOnly) occurrences[0] = candidate;
      else occurrences.push(candidate);
      if (occurrences.length >= limit) break;
    }
  }

  return occurrences;
}

interface ParsedCronField {
  readonly values: ReadonlySet<number>;
  readonly wildcard: boolean;
}

interface ParsedCron {
  readonly minute: ParsedCronField;
  readonly hour: ParsedCronField;
  readonly dayOfMonth: ParsedCronField;
  readonly month: ParsedCronField;
  readonly dayOfWeek: ParsedCronField;
}

interface LocalCronParts {
  readonly minute: number;
  readonly hour: number;
  readonly dayOfMonth: number;
  readonly month: number;
  readonly dayOfWeek: number;
}

function parseCronExpression(expression: string): ParsedCron {
  const fields = expression.trim().split(/\s+/u);
  const minute = fields[0];
  const hour = fields[1];
  const dayOfMonth = fields[2];
  const month = fields[3];
  const dayOfWeek = fields[4];

  if (
    minute === undefined
    || hour === undefined
    || dayOfMonth === undefined
    || month === undefined
    || dayOfWeek === undefined
  ) {
    throw new Error('Expected a five-field cron expression.');
  }

  return {
    minute: parseCronField(minute, 0, 59),
    hour: parseCronField(hour, 0, 23),
    dayOfMonth: parseCronField(dayOfMonth, 1, 31),
    month: parseCronField(month, 1, 12),
    dayOfWeek: parseCronField(dayOfWeek, 0, 7, true),
  };
}

function parseCronField(
  field: string,
  minimum: number,
  maximum: number,
  normalizeSunday = false,
): ParsedCronField {
  const values = new Set<number>();

  for (const part of field.split(',')) {
    const [rangeExpression, stepExpression] = part.split('/');
    if (rangeExpression === undefined) throw new Error(`Invalid cron field: ${field}`);
    const step = stepExpression === undefined ? 1 : Number(stepExpression);
    if (!Number.isInteger(step) || step <= 0) throw new Error(`Invalid cron field: ${field}`);
    const [start, end] = rangeExpression === '*'
      ? [minimum, maximum]
      : parseCronRange(rangeExpression);

    for (let value = start; value <= end; value += step) {
      if (value < minimum || value > maximum) throw new Error(`Invalid cron field: ${field}`);
      values.add(normalizeSunday && value === 7 ? 0 : value);
    }
  }

  return { values, wildcard: field === '*' };
}

function parseCronRange(expression: string): readonly [number, number] {
  const values = expression.split('-').map(Number);
  const start = values[0];
  const end = values.length === 1 ? start : values[1];

  if (
    values.length > 2
    || start === undefined
    || end === undefined
    || !Number.isInteger(start)
    || !Number.isInteger(end)
    || start > end
  ) {
    throw new Error(`Invalid cron range: ${expression}`);
  }

  return [start, end];
}

function createCronFormatter(timezone: string): Intl.DateTimeFormat {
  try {
    return new Intl.DateTimeFormat('en-US-u-ca-gregory-nu-latn', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
  } catch {
    throw new InvalidScheduleTimezoneError(timezone);
  }
}

function localCronParts(formatter: Intl.DateTimeFormat, date: Date): LocalCronParts {
  const parts = new Map(formatter.formatToParts(date).map((part) => [part.type, part.value]));
  const weekday = parts.get('weekday');
  const weekdayNumber = weekday === undefined
    ? undefined
    : ({ Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 } as const)[
        weekday as 'Sun' | 'Mon' | 'Tue' | 'Wed' | 'Thu' | 'Fri' | 'Sat'
      ];
  const minute = Number(parts.get('minute'));
  const hour = Number(parts.get('hour'));
  const dayOfMonth = Number(parts.get('day'));
  const month = Number(parts.get('month'));

  if (
    weekdayNumber === undefined
    || !Number.isInteger(minute)
    || !Number.isInteger(hour)
    || !Number.isInteger(dayOfMonth)
    || !Number.isInteger(month)
  ) {
    throw new Error('Could not resolve timezone-local cron fields.');
  }

  return { minute, hour, dayOfMonth, month, dayOfWeek: weekdayNumber };
}

function matchesCron(cron: ParsedCron, parts: LocalCronParts): boolean {
  const calendarDayMatches = cron.dayOfMonth.values.has(parts.dayOfMonth);
  const weekdayMatches = cron.dayOfWeek.values.has(parts.dayOfWeek);
  const dayMatches = !cron.dayOfMonth.wildcard && !cron.dayOfWeek.wildcard
    ? calendarDayMatches || weekdayMatches
    : calendarDayMatches && weekdayMatches;

  return cron.minute.values.has(parts.minute)
    && cron.hour.values.has(parts.hour)
    && cron.month.values.has(parts.month)
    && dayMatches;
}

function initialEvaluationBoundary(schedule: ScheduleRecord): Date {
  const createdAt = Date.parse(schedule.createdAt);
  let earliestOccurrence = createdAt;

  if (schedule.mode.type === 'delayed') earliestOccurrence = Date.parse(schedule.mode.runAt);
  if (schedule.mode.type === 'interval' && schedule.mode.startAt !== undefined) {
    earliestOccurrence = Date.parse(schedule.mode.startAt);
  }

  return new Date(Math.min(createdAt, earliestOccurrence) - 1);
}

function toScheduleRecord(row: Selectable<HelixDatabase['schedules']>): ScheduleRecord {
  return scheduleRecordSchema.parse({
    id: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id,
    name: row.name,
    description: row.description,
    state: row.state,
    target: row.target_json,
    mode: row.mode_json,
    misfirePolicy: row.misfire_policy,
    fireIdempotencyKeyPrefix: row.fire_idempotency_key_prefix,
    metadata: row.metadata_json,
    createdAt: toDate(row.created_at).toISOString(),
    updatedAt: toDate(row.updated_at).toISOString(),
  });
}

function toScheduleFireRecord(row: Selectable<HelixDatabase['schedule_fires']>): ScheduleFireRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id,
    scheduleId: row.schedule_id,
    definitionFingerprint: row.definition_fingerprint_sha256,
    scheduledFor: toDate(row.scheduled_for),
    fireIdempotencyKey: row.fire_idempotency_key,
    target: scheduleTargetSchema.parse(row.target_json),
    state: row.state,
    attemptCount: row.attempt_count,
    nextAttemptAt: toDate(row.next_attempt_at),
    claimOwner: row.claim_owner,
    claimToken: row.claim_token,
    claimedAt: nullableDate(row.claimed_at),
    leaseExpiresAt: nullableDate(row.lease_expires_at),
    completedAt: nullableDate(row.completed_at),
    failedAt: nullableDate(row.failed_at),
    lastError: row.last_error,
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  };
}

function toDate(value: Date | string | null): Date {
  if (value === null) throw new Error('Expected a persisted timestamp.');
  return value instanceof Date ? value : new Date(value);
}

function nullableDate(value: Date | string | null): Date | null {
  return value === null ? null : toDate(value);
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;

  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(',')}}`;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function mutableRunResult(): {
  schedulesEvaluated: number;
  scheduleEvaluationFailures: number;
  firesEnqueued: number;
  firesClaimed: number;
  firesCompleted: number;
  firesRetrying: number;
  firesFailed: number;
  lostClaims: number;
} {
  return {
    schedulesEvaluated: 0,
    scheduleEvaluationFailures: 0,
    firesEnqueued: 0,
    firesClaimed: 0,
    firesCompleted: 0,
    firesRetrying: 0,
    firesFailed: 0,
    lostClaims: 0,
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message;
  if (typeof error === 'string' && error.trim().length > 0) return error;
  return 'Unknown schedule target activation error';
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer.`);
  return value;
}

function nonNegativeInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer.`);
  return value;
}

function assertNonBlank(value: string, name: string): string {
  if (value.trim().length === 0) throw new Error(`${name} must be non-blank.`);
  return value;
}

async function abortableDelay(durationMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;

  await new Promise<void>((resolve) => {
    const timeout = setTimeout(finish, durationMs);

    function finish(): void {
      clearTimeout(timeout);
      signal.removeEventListener('abort', finish);
      resolve();
    }

    signal.addEventListener('abort', finish, { once: true });
  });
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted ?? false;
}
