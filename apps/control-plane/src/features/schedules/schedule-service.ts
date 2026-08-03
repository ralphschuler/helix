import type { Kysely, Selectable, Updateable } from 'kysely';
import type {
  AuthContext,
  CreateScheduleRequest,
  ScheduleRecord,
  TenantProjectScope,
  UpdateScheduleRequest,
} from '@helix/contracts';
import { scheduleRecordSchema } from '@helix/contracts';

import type { HelixDatabase } from '../../db/schema.js';
import { assertProjectPermission } from '../iam/authorization.js';
import type { SecurityAuditSink } from '../iam/security-audit.js';
import { randomUuidV7LikeId } from '../iam/token-secrets.js';

export interface CreateScheduleInput extends TenantProjectScope {
  readonly request: CreateScheduleRequest;
}

export interface GetScheduleInput extends TenantProjectScope {
  readonly scheduleId: string;
}

export interface UpdateScheduleInput extends GetScheduleInput {
  readonly request: UpdateScheduleRequest;
}

export type DeleteScheduleInput = GetScheduleInput;

export interface ScheduleRepositoryCreateInput {
  readonly schedule: ScheduleRecord;
}

export interface ScheduleRepositoryUpdateInput extends GetScheduleInput {
  readonly patch: UpdateScheduleRequest;
  readonly updatedAt: string;
}

export interface ScheduleRepositoryDeleteInput extends DeleteScheduleInput {
  readonly deletedAt: string;
}

export interface ScheduleRepository {
  createSchedule(input: ScheduleRepositoryCreateInput): Promise<ScheduleRecord>;
  findSchedule(input: GetScheduleInput): Promise<ScheduleRecord | null>;
  listSchedules(input: TenantProjectScope): Promise<ScheduleRecord[]>;
  updateSchedule(input: ScheduleRepositoryUpdateInput): Promise<ScheduleRecord | null>;
  deleteSchedule(input: ScheduleRepositoryDeleteInput): Promise<boolean>;
}

export interface ScheduleServiceOptions {
  readonly repository: ScheduleRepository;
  readonly auditSink?: SecurityAuditSink;
  readonly now?: () => Date;
  readonly generateId?: () => string;
}

export class ScheduleService {
  private readonly repository: ScheduleRepository;
  private readonly auditSink: SecurityAuditSink;
  private readonly now: () => Date;
  private readonly generateId: () => string;

  constructor(options: ScheduleServiceOptions) {
    this.repository = options.repository;
    this.auditSink = options.auditSink ?? new NoopSecurityAuditSink();
    this.now = options.now ?? (() => new Date());
    this.generateId = options.generateId ?? (() => randomUuidV7LikeId(this.now()));
  }

  async createSchedule(authContext: AuthContext, input: CreateScheduleInput): Promise<ScheduleRecord> {
    assertProjectPermission(authContext, input, 'schedules:create');

    const timestamp = this.now().toISOString();
    const schedule: ScheduleRecord = {
      id: this.generateId(),
      tenantId: input.tenantId,
      projectId: input.projectId,
      name: input.request.name,
      description: input.request.description ?? null,
      state: input.request.state ?? 'enabled',
      target: cloneJson(input.request.target),
      mode: cloneJson(input.request.mode),
      misfirePolicy: input.request.misfirePolicy ?? 'skip',
      fireIdempotencyKeyPrefix: input.request.fireIdempotencyKeyPrefix,
      metadata: cloneJson(input.request.metadata ?? {}),
      createdAt: timestamp,
      updatedAt: timestamp,
    };

    const created = await this.repository.createSchedule({ schedule });
    await this.recordAudit(authContext, created, 'schedule.created');
    return created;
  }

  async getSchedule(authContext: AuthContext, input: GetScheduleInput): Promise<ScheduleRecord | null> {
    assertProjectPermission(authContext, input, 'schedules:read');

    return this.repository.findSchedule(input);
  }

  async listSchedules(authContext: AuthContext, input: TenantProjectScope): Promise<ScheduleRecord[]> {
    assertProjectPermission(authContext, input, 'schedules:read');

    return this.repository.listSchedules(input);
  }

  async updateSchedule(authContext: AuthContext, input: UpdateScheduleInput): Promise<ScheduleRecord | null> {
    assertProjectPermission(authContext, input, 'schedules:update');

    const updated = await this.repository.updateSchedule({
      tenantId: input.tenantId,
      projectId: input.projectId,
      scheduleId: input.scheduleId,
      patch: input.request,
      updatedAt: this.now().toISOString(),
    });

    if (updated !== null) {
      await this.recordAudit(authContext, updated, classifyScheduleUpdateAction(input.request));
    }

    return updated;
  }

  async deleteSchedule(authContext: AuthContext, input: DeleteScheduleInput): Promise<boolean> {
    assertProjectPermission(authContext, input, 'schedules:delete');

    const existing = await this.repository.findSchedule(input);
    const deleted = await this.repository.deleteSchedule({
      ...input,
      deletedAt: this.now().toISOString(),
    });

    if (deleted && existing !== null) {
      await this.recordAudit(authContext, existing, 'schedule.deleted');
    }

    return deleted;
  }

  private async recordAudit(authContext: AuthContext, schedule: ScheduleRecord, action: string): Promise<void> {
    await this.auditSink.record({
      id: this.generateId(),
      tenantId: schedule.tenantId,
      projectId: schedule.projectId,
      actor: authContext.principal,
      action,
      resourceType: 'schedule',
      resourceId: schedule.id,
      metadata: {
        retentionPolicyId: getRetentionPolicyId(schedule),
        scheduleName: schedule.name,
      },
      occurredAt: this.now(),
    });
  }
}

export class InMemoryScheduleRepository implements ScheduleRepository {
  readonly schedules: ScheduleRecord[] = [];
  private readonly deletedScheduleKeys = new Set<string>();

  async createSchedule(input: ScheduleRepositoryCreateInput): Promise<ScheduleRecord> {
    const schedule = cloneSchedule(input.schedule);
    this.schedules.push(schedule);
    return cloneSchedule(schedule);
  }

  async findSchedule(input: GetScheduleInput): Promise<ScheduleRecord | null> {
    const schedule = this.schedules.find((candidate) =>
      matchesScope(candidate, input)
      && candidate.id === input.scheduleId
      && !this.deletedScheduleKeys.has(scheduleKey(candidate)));
    return schedule === undefined ? null : cloneSchedule(schedule);
  }

  async listSchedules(input: TenantProjectScope): Promise<ScheduleRecord[]> {
    return this.schedules
      .filter((schedule) =>
        matchesScope(schedule, input)
        && !this.deletedScheduleKeys.has(scheduleKey(schedule)))
      .map((schedule) => cloneSchedule(schedule));
  }

  async updateSchedule(input: ScheduleRepositoryUpdateInput): Promise<ScheduleRecord | null> {
    const index = this.schedules.findIndex((schedule) =>
      matchesScope(schedule, input)
      && schedule.id === input.scheduleId
      && !this.deletedScheduleKeys.has(scheduleKey(schedule)));

    if (index === -1) {
      return null;
    }

    const current = this.schedules[index];

    if (current === undefined) {
      return null;
    }

    const updated: ScheduleRecord = {
      ...current,
      name: input.patch.name ?? current.name,
      description: input.patch.description !== undefined ? input.patch.description : current.description,
      state: input.patch.state ?? current.state,
      target: input.patch.target !== undefined ? cloneJson(input.patch.target) : current.target,
      mode: input.patch.mode !== undefined ? cloneJson(input.patch.mode) : current.mode,
      misfirePolicy: input.patch.misfirePolicy ?? current.misfirePolicy,
      fireIdempotencyKeyPrefix: input.patch.fireIdempotencyKeyPrefix ?? current.fireIdempotencyKeyPrefix,
      metadata: input.patch.metadata !== undefined ? cloneJson(input.patch.metadata) : current.metadata,
      updatedAt: input.updatedAt,
    };
    this.schedules[index] = updated;
    return cloneSchedule(updated);
  }

  async deleteSchedule(input: ScheduleRepositoryDeleteInput): Promise<boolean> {
    const schedule = this.schedules.find((candidate) =>
      matchesScope(candidate, input)
      && candidate.id === input.scheduleId
      && !this.deletedScheduleKeys.has(scheduleKey(candidate)));

    if (schedule === undefined) {
      return false;
    }

    this.deletedScheduleKeys.add(scheduleKey(schedule));
    return true;
  }
}

export class KyselyScheduleRepository implements ScheduleRepository {
  constructor(private readonly db: Kysely<HelixDatabase>) {}

  async createSchedule(input: ScheduleRepositoryCreateInput): Promise<ScheduleRecord> {
    const row = await this.db
      .insertInto('schedules')
      .values(toScheduleRow(input.schedule))
      .returningAll()
      .executeTakeFirstOrThrow();

    return toScheduleRecord(row);
  }

  async findSchedule(input: GetScheduleInput): Promise<ScheduleRecord | null> {
    const row = await this.db
      .selectFrom('schedules')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('project_id', '=', input.projectId)
      .where('id', '=', input.scheduleId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();

    return row === undefined ? null : toScheduleRecord(row);
  }

  async listSchedules(input: TenantProjectScope): Promise<ScheduleRecord[]> {
    const rows = await this.db
      .selectFrom('schedules')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('project_id', '=', input.projectId)
      .where('deleted_at', 'is', null)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute();

    return rows.map(toScheduleRecord);
  }

  async updateSchedule(input: ScheduleRepositoryUpdateInput): Promise<ScheduleRecord | null> {
    const patch: Updateable<HelixDatabase['schedules']> = {
      updated_at: input.updatedAt,
    };

    if (input.patch.name !== undefined) patch.name = input.patch.name;
    if (input.patch.description !== undefined) patch.description = input.patch.description;
    if (input.patch.state !== undefined) patch.state = input.patch.state;
    if (input.patch.target !== undefined) patch.target_json = cloneJson(input.patch.target);
    if (input.patch.mode !== undefined) patch.mode_json = cloneJson(input.patch.mode);
    if (input.patch.misfirePolicy !== undefined) patch.misfire_policy = input.patch.misfirePolicy;
    if (input.patch.fireIdempotencyKeyPrefix !== undefined) {
      patch.fire_idempotency_key_prefix = input.patch.fireIdempotencyKeyPrefix;
    }
    if (input.patch.metadata !== undefined) patch.metadata_json = cloneJson(input.patch.metadata);

    const row = await this.db
      .updateTable('schedules')
      .set(patch)
      .where('tenant_id', '=', input.tenantId)
      .where('project_id', '=', input.projectId)
      .where('id', '=', input.scheduleId)
      .where('deleted_at', 'is', null)
      .returningAll()
      .executeTakeFirst();

    return row === undefined ? null : toScheduleRecord(row);
  }

  async deleteSchedule(input: ScheduleRepositoryDeleteInput): Promise<boolean> {
    const deleted = await this.db
      .updateTable('schedules')
      .set({
        state: 'disabled',
        deleted_at: input.deletedAt,
        updated_at: input.deletedAt,
      })
      .where('tenant_id', '=', input.tenantId)
      .where('project_id', '=', input.projectId)
      .where('id', '=', input.scheduleId)
      .where('deleted_at', 'is', null)
      .returning('id')
      .executeTakeFirst();

    return deleted !== undefined;
  }
}

function toScheduleRow(schedule: ScheduleRecord) {
  return {
    id: schedule.id,
    tenant_id: schedule.tenantId,
    project_id: schedule.projectId,
    name: schedule.name,
    description: schedule.description,
    state: schedule.state,
    target_json: cloneJson(schedule.target),
    mode_json: cloneJson(schedule.mode),
    misfire_policy: schedule.misfirePolicy,
    fire_idempotency_key_prefix: schedule.fireIdempotencyKeyPrefix,
    metadata_json: cloneJson(schedule.metadata),
    created_at: schedule.createdAt,
    updated_at: schedule.updatedAt,
    deleted_at: null,
  };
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
    createdAt: toIsoTimestamp(row.created_at),
    updatedAt: toIsoTimestamp(row.updated_at),
  });
}

function toIsoTimestamp(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function classifyScheduleUpdateAction(request: UpdateScheduleRequest): string {
  if (request.state === 'disabled') {
    return 'schedule.disabled';
  }

  if (request.state === 'enabled') {
    return 'schedule.enabled';
  }

  return 'schedule.updated';
}

function getRetentionPolicyId(schedule: ScheduleRecord): string | null {
  const retentionPolicyId = schedule.metadata.retentionPolicyId;
  return typeof retentionPolicyId === 'string' ? retentionPolicyId : null;
}

function matchesScope(schedule: TenantProjectScope, scope: TenantProjectScope): boolean {
  return schedule.tenantId === scope.tenantId && schedule.projectId === scope.projectId;
}

function scheduleKey(schedule: TenantProjectScope & { readonly id: string }): string {
  return `${schedule.tenantId}:${schedule.projectId}:${schedule.id}`;
}

function cloneSchedule(schedule: ScheduleRecord): ScheduleRecord {
  return cloneJson(schedule);
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

class NoopSecurityAuditSink implements SecurityAuditSink {
  async record(): Promise<void> {
    return;
  }
}
