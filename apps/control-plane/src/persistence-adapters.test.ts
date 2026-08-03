import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
} from 'kysely';
import { describe, expect, it } from 'vitest';
import type { ProcessorRegistryRecord, ScheduleRecord } from '@helix/contracts';

import type { HelixDatabase } from './db/schema.js';
import { KyselyAgentRepository } from './features/agents/agent-auth.js';
import {
  KyselyLocalAuthRepository,
  LocalAuthBootstrapScopeMismatchError,
  type BootstrapAdminInput,
} from './features/auth/local-auth-repository.js';
import {
  KyselyCustomRoleRepository,
  type CustomRoleRecord,
} from './features/iam/custom-roles.js';
import { KyselyProjectApiKeyRepository } from './features/iam/project-api-keys.js';
import { KyselySecurityAuditSink } from './features/iam/security-audit.js';
import { KyselyProcessorRegistryRepository } from './features/processors/processor-registry.js';
import {
  KyselyRuntimeEventStoreProjection,
  RuntimeEventCursorExpiredError,
} from './features/runtime/event-store.js';
import {
  KyselyScheduleExecutionStore,
  scheduleDefinitionFingerprint,
} from './features/schedules/schedule-executor.js';
import { KyselyScheduleRepository } from './features/schedules/schedule-service.js';

const tenantId = '01890f42-98c4-7cc3-8a5e-0c567f1d3a77';
const projectId = '01890f42-98c4-7cc3-9a5e-0c567f1d3a78';
const scheduleId = '01890f42-98c4-7cc3-aa5e-0c567f1d4a03';
const eventId = '01890f42-98c4-7cc3-aa5e-0c567f1d3d11';

describe('Kysely durable adapters', () => {
  it('bootstraps into exact existing tenant, organization, and project slugs', async () => {
    const input = createBootstrapInput();
    const { db, driver } = createRecordingDatabase([
      [],
      [],
      [{ id: tenantId }],
      [{ id: input.organization.id }],
      [{ id: projectId, organization_id: input.organization.id }],
      [],
      [],
    ]);
    const repository = new KyselyLocalAuthRepository(db);

    await expect(repository.bootstrapAdmin(input)).resolves.toMatchObject({
      status: 'created',
      tenantId,
      organizationId: input.organization.id,
      projectId,
    });
    expect(driver.queries.some((query) => query.sql.startsWith('insert into "tenants"'))).toBe(false);
    expect(driver.queries.some((query) => query.sql.startsWith('insert into "organizations"'))).toBe(false);
    expect(driver.queries.some((query) => query.sql.startsWith('insert into "projects"'))).toBe(false);
    expect(driver.queries.some((query) => query.sql.startsWith('insert into "local_users"'))).toBe(true);
    expectSerializedJsonArrayParameter(
      driver.queries.find((query) =>
        query.sql.startsWith('insert into "user_project_memberships"'),
      ),
      input.membership.permissions,
    );
    await db.destroy();
  });

  it('fails closed when configured bootstrap slugs do not match existing scope data', async () => {
    const input = createBootstrapInput();
    const cases = [
      {
        scope: 'tenant' as const,
        results: [[], [], [], [{ slug: 'legacy-tenant' }]],
      },
      {
        scope: 'organization' as const,
        results: [
          [],
          [],
          [{ id: tenantId }],
          [],
          [{ slug: 'legacy-organization' }],
        ],
      },
      {
        scope: 'project' as const,
        results: [
          [],
          [],
          [{ id: tenantId }],
          [{ id: input.organization.id }],
          [],
          [{ slug: 'legacy-project' }],
        ],
      },
    ];

    for (const testCase of cases) {
      const { db, driver } = createRecordingDatabase(testCase.results);
      const repository = new KyselyLocalAuthRepository(db);
      const bootstrap = repository.bootstrapAdmin(input);

      await expect(bootstrap).rejects.toMatchObject({
        name: LocalAuthBootstrapScopeMismatchError.name,
        scope: testCase.scope,
      });
      await bootstrap.catch((error: unknown) => {
        expect(error).toBeInstanceOf(LocalAuthBootstrapScopeMismatchError);
        expect(error instanceof Error ? error.message : String(error)).toContain(
          `HELIX_BOOTSTRAP_${testCase.scope.toUpperCase()}_SLUG`,
        );
      });
      expect(driver.queries.some((query) => query.sql.startsWith('insert into'))).toBe(false);
      await db.destroy();
    }
  });

  it('scopes local-user listing and membership disable transactions to one project', async () => {
    const userId = '01890f42-98c4-7cc3-aa5e-0c567f1d4c01';
    const membershipId = '01890f42-98c4-7cc3-aa5e-0c567f1d4c02';
    const replacementMembershipId = '01890f42-98c4-7cc3-aa5e-0c567f1d4c03';
    const changedAt = new Date('2026-08-03T08:00:00.000Z');
    const userRow = {
      id: userId,
      email: 'shared@example.com',
      normalized_email: 'shared@example.com',
      display_name: 'Shared user',
      password_hash_scrypt: 'scrypt$hash',
      disabled_at: null,
      password_changed_at: changedAt,
      created_at: changedAt,
      updated_at: changedAt,
    };
    const { db, driver } = createRecordingDatabase([
      [userRow],
      [{ id: userId }],
      [{ id: membershipId, is_default: true }],
      [],
      [],
      [{ id: replacementMembershipId, is_default: false }],
      [],
      [],
    ]);
    const repository = new KyselyLocalAuthRepository(db);
    const auditEvent = {
      id: '01890f42-98c4-7cc3-aa5e-0c567f1d4c04',
      tenantId,
      projectId,
      actor: { type: 'user' as const, id: 'local-user-admin' },
      action: 'local_user.project_access_disabled',
      resourceType: 'local_user',
      resourceId: userId,
      metadata: { email: userRow.email, projectId },
      occurredAt: changedAt,
    };

    await expect(repository.listUsers({ tenantId, projectId })).resolves.toMatchObject([
      { id: userId, email: userRow.email },
    ]);
    await expect(repository.disableUserProjectAccessWithAudit({
      tenantId,
      projectId,
      userId,
      disabledAt: changedAt,
    }, auditEvent)).resolves.toBe(true);

    expect(driver.queries[0]?.parameters).toEqual([tenantId, projectId]);
    expect(driver.queries[0]?.sql).toContain('"membership"."disabled_at" is null');
    expect(driver.queries[2]?.parameters).toEqual([userId, tenantId, projectId]);
    expect(driver.queries[2]?.sql).toContain('"disabled_at" is null');
    expect(driver.queries[3]?.sql).toContain('update "user_project_memberships"');
    expect(driver.queries[4]?.sql).toContain('"membership_id"');
    expect(driver.queries[5]?.sql).toContain('order by "is_default" desc');
    expect(driver.queries[6]?.parameters).toContain(replacementMembershipId);
    expect(driver.queries.some((query) => query.sql.startsWith('update "local_users"'))).toBe(false);
    expect(driver.queries[7]?.parameters).toContain(auditEvent.action);
    await db.destroy();
  });

  it('globally disables a local user only after their final active membership is disabled', async () => {
    const userId = '01890f42-98c4-7cc3-aa5e-0c567f1d4d01';
    const membershipId = '01890f42-98c4-7cc3-aa5e-0c567f1d4d02';
    const changedAt = new Date('2026-08-03T08:00:00.000Z');
    const { db, driver } = createRecordingDatabase([
      [{ id: userId }],
      [{ id: membershipId, is_default: true }],
      [],
      [],
      [],
      [],
      [],
    ]);
    const repository = new KyselyLocalAuthRepository(db);

    await expect(repository.disableUserProjectAccess({
      tenantId,
      projectId,
      userId,
      disabledAt: changedAt,
    })).resolves.toBe(true);

    expect(driver.queries).toHaveLength(7);
    expect(driver.queries[4]?.sql).toContain('from "user_project_memberships"');
    expect(driver.queries[5]?.sql).toContain('update "local_users"');
    expect(driver.queries[5]?.parameters).toContain(userId);
    expect(driver.queries[6]?.sql).toContain('update "browser_sessions"');
    expect(driver.queries[6]?.parameters).toContain(userId);
    await db.destroy();
  });

  it('round-trips all schedule fields through tenant/project-scoped queries', async () => {
    const schedule = createSchedule();
    const scheduleRow = toScheduleRow(schedule);
    const deletedAt = '2026-05-16T12:00:00.000Z';
    const updatedRow = { ...scheduleRow, state: 'disabled', updated_at: new Date('2026-05-16T11:00:00.000Z') };
    const { db, driver } = createRecordingDatabase([
      [scheduleRow],
      [scheduleRow],
      [scheduleRow],
      [updatedRow],
      [{ id: scheduleId }],
    ]);
    const repository = new KyselyScheduleRepository(db);

    await expect(repository.createSchedule({ schedule })).resolves.toEqual(schedule);
    await expect(repository.findSchedule({ tenantId, projectId, scheduleId })).resolves.toEqual(schedule);
    await expect(repository.listSchedules({ tenantId, projectId })).resolves.toEqual([schedule]);
    await expect(repository.updateSchedule({
      tenantId,
      projectId,
      scheduleId,
      patch: { state: 'disabled' },
      updatedAt: '2026-05-16T11:00:00.000Z',
    })).resolves.toMatchObject({ state: 'disabled', updatedAt: '2026-05-16T11:00:00.000Z' });
    await expect(repository.deleteSchedule({
      tenantId,
      projectId,
      scheduleId,
      deletedAt,
    })).resolves.toBe(true);

    expect(driver.queries).toHaveLength(5);
    expect(driver.queries[1]?.sql).toContain('where "tenant_id" = $1 and "project_id" = $2 and "id" = $3 and "deleted_at" is null');
    expect(driver.queries[1]?.parameters).toEqual([tenantId, projectId, scheduleId]);
    expect(driver.queries[2]?.sql).toContain('"deleted_at" is null');
    expect(driver.queries[3]?.parameters).toContain('disabled');
    expect(driver.queries[3]?.sql).toContain('"deleted_at" is null');
    expect(driver.queries[4]?.sql).toContain('update "schedules"');
    expect(driver.queries[4]?.sql).not.toContain('delete from');
    expect(driver.queries[4]?.sql).toContain('"deleted_at" is null');
    expect(driver.queries[4]?.parameters).toContain(deletedAt);
    expect(driver.queries[4]?.sql).toContain('returning "id"');
    await db.destroy();
  });

  it('excludes soft-deleted schedules from scheduler evaluation', async () => {
    const { db, driver } = createRecordingDatabase([[]]);
    const store = new KyselyScheduleExecutionStore(db);

    await expect(store.listSchedulesForEvaluation({
      now: new Date('2026-05-16T12:00:00.000Z'),
      limit: 25,
    })).resolves.toEqual([]);

    expect(driver.queries).toHaveLength(1);
    expect(driver.queries[0]?.sql).toContain('"schedules"."state" = $1');
    expect(driver.queries[0]?.sql).toContain('"schedules"."deleted_at" is null');
    await db.destroy();
  });

  it('supersedes a due fire instead of claiming it after the schedule definition changes', async () => {
    const original = createSchedule();
    const changedTarget = {
      type: 'job' as const,
      request: { priority: 99, metadata: { source: 'updated-schedule' } },
    };
    const timestamp = new Date('2026-05-16T12:00:00.000Z');
    const staleFire = {
      id: '01890f42-98c4-7cc3-aa5e-0c567f1d4a04',
      tenant_id: tenantId,
      project_id: projectId,
      schedule_id: scheduleId,
      definition_fingerprint_sha256: scheduleDefinitionFingerprint(original),
      scheduled_for: timestamp,
      fire_idempotency_key: `schedule:nightly-thumbnail:${scheduleId}:${timestamp.toISOString()}`,
      target_json: original.target,
      state: 'pending',
      attempt_count: 0,
      next_attempt_at: timestamp,
      claim_owner: null,
      claim_token: null,
      claimed_at: null,
      lease_expires_at: null,
      completed_at: null,
      failed_at: null,
      last_error: null,
      created_at: timestamp,
      updated_at: timestamp,
      current_schedule_target_json: changedTarget,
      current_schedule_mode_json: original.mode,
      current_schedule_misfire_policy: original.misfirePolicy,
      current_schedule_fire_key_prefix: original.fireIdempotencyKeyPrefix,
    };
    const { db, driver } = createRecordingDatabase([[staleFire], [], []]);
    const store = new KyselyScheduleExecutionStore(db);

    await expect(store.claimDueFire({
      now: timestamp,
      claimOwner: 'scheduler-a',
      claimToken: '01890f42-98c4-7cc3-aa5e-0c567f1d4a05',
      leaseExpiresAt: new Date('2026-05-16T12:00:30.000Z'),
    })).resolves.toBeNull();

    expect(driver.queries).toHaveLength(3);
    expect(driver.queries[0]?.sql).toContain('current_schedule_target_json');
    expect(driver.queries[1]?.sql).toContain('update "schedule_fires"');
    expect(driver.queries[1]?.parameters).toContain('superseded');
    expect(driver.queries.filter((query) => query.sql.startsWith('update "schedule_fires"'))).toHaveLength(1);
    await db.destroy();
  });

  it('persists custom roles and security audit events without external identity state', async () => {
    const createdAt = new Date('2026-05-16T10:00:00.000Z');
    const role: CustomRoleRecord = {
      id: '01890f42-98c4-7cc3-aa5e-0c567f1d4b01',
      tenantId,
      slug: 'job-reader',
      name: 'Job reader',
      permissions: ['jobs:read'],
      disabledAt: null,
      createdAt,
      updatedAt: createdAt,
    };
    const roleRow = {
      id: role.id,
      tenant_id: tenantId,
      slug: role.slug,
      name: role.name,
      permissions_json: role.permissions,
      disabled_at: null,
      created_at: createdAt,
      updated_at: createdAt,
    };
    const { db, driver } = createRecordingDatabase([[], [roleRow], [roleRow], [], []]);
    const roles = new KyselyCustomRoleRepository(db);

    await roles.insertCustomRole(role);
    await expect(roles.findCustomRoleBySlug({ tenantId, slug: role.slug })).resolves.toEqual(role);
    await expect(roles.listCustomRoles({ tenantId })).resolves.toEqual([role]);
    await roles.updateCustomRole({ ...role, disabledAt: createdAt });

    const audit = new KyselySecurityAuditSink(db);
    await audit.record({
      id: '01890f42-98c4-7cc3-aa5e-0c567f1d4b02',
      tenantId,
      projectId,
      actor: { type: 'user', id: 'local-user-1' },
      action: 'schedule.disabled',
      resourceType: 'schedule',
      resourceId: scheduleId,
      metadata: { source: 'control-plane' },
      occurredAt: createdAt,
    });

    expect(driver.queries[1]?.parameters).toEqual([tenantId, role.slug]);
    expect(driver.queries[2]?.sql).toContain('order by "slug" asc');
    expect(driver.queries[3]?.sql).toContain('where "tenant_id" = $5 and "id" = $6');
    expectSerializedJsonArrayParameter(driver.queries[0], role.permissions);
    expectSerializedJsonArrayParameter(driver.queries[3], role.permissions);
    expect(driver.queries[4]?.parameters).toContain('local-user-1');
    expect(driver.queries[4]?.parameters).toContain('schedule.disabled');
    await db.destroy();
  });

  it('serializes direct JSON array columns before passing them to PostgreSQL', async () => {
    const createdAt = new Date('2026-05-16T10:00:00.000Z');
    const processor: ProcessorRegistryRecord = {
      id: '01890f42-98c4-7cc3-aa5e-0c567f1d4b20',
      tenantId,
      projectId,
      agentId: '01890f42-98c4-7cc3-aa5e-0c567f1d4b21',
      capabilities: [{ name: 'thumbnail', version: '1.2.0' }],
      hardware: { gpu: false, memoryMb: 4096 },
      region: 'eu-central-1',
      labels: { pool: 'default' },
      tags: ['image', 'cpu'],
      routingExplanation: {
        eligible: true,
        reasons: ['capability matched'],
        matchedCapabilities: ['thumbnail'],
        rejectedConstraints: [],
        metadata: {},
      },
      lastHeartbeatAt: createdAt.toISOString(),
      healthStatus: 'healthy',
      createdAt: createdAt.toISOString(),
      updatedAt: createdAt.toISOString(),
    };
    const processorRow = {
      id: processor.id,
      tenant_id: tenantId,
      project_id: projectId,
      agent_id: processor.agentId,
      capabilities_json: { items: processor.capabilities },
      hardware_json: processor.hardware,
      region: processor.region,
      labels_json: processor.labels,
      tags_json: processor.tags,
      routing_explanation_json: processor.routingExplanation,
      last_heartbeat_at: createdAt,
      health_status: processor.healthStatus,
      created_at: createdAt,
      updated_at: createdAt,
    };
    const { db, driver } = createRecordingDatabase([
      [],
      [],
      [],
      [processorRow],
      [processorRow],
    ]);

    await new KyselyProjectApiKeyRepository(db).insert({
      id: '01890f42-98c4-7cc3-aa5e-0c567f1d4b22',
      tenantId,
      projectId,
      name: 'CI producer',
      keyPrefix: 'helix_pk_ci',
      secretHashSha256: 'v1$hash',
      permissions: ['jobs:read'],
      createdByType: 'user',
      createdById: 'local-user-1',
      revokedAt: null,
      revokedByType: null,
      revokedById: null,
      createdAt,
      updatedAt: createdAt,
    });

    const agents = new KyselyAgentRepository(db);
    await agents.insertAgent({
      id: processor.agentId,
      tenantId,
      projectId,
      name: 'CI processor',
      credentialPrefix: 'helix_agent_ci',
      credentialHashSha256: 'v1$hash',
      permissions: ['agents:register'],
      createdByType: 'user',
      createdById: 'local-user-1',
      revokedAt: null,
      revokedByType: null,
      revokedById: null,
      createdAt,
      updatedAt: createdAt,
    });
    await agents.insertAgentToken({
      id: '01890f42-98c4-7cc3-aa5e-0c567f1d4b23',
      tenantId,
      projectId,
      agentId: processor.agentId,
      tokenPrefix: 'helix_at_ci',
      tokenHashSha256: 'v1$hash',
      permissions: ['agents:claim'],
      expiresAt: new Date('2026-05-16T10:15:00.000Z'),
      revokedAt: null,
      createdAt,
    });

    const processors = new KyselyProcessorRegistryRepository(db);
    await processors.upsertProcessor(processor);
    await processors.recordHeartbeat({ processor, events: [], outbox: [] });

    expectSerializedJsonArrayParameter(driver.queries[0], ['jobs:read']);
    expectSerializedJsonArrayParameter(driver.queries[1], ['agents:register']);
    expectSerializedJsonArrayParameter(driver.queries[2], ['agents:claim']);
    expectSerializedJsonArrayParameter(driver.queries[3], processor.tags, 2);
    expectSerializedJsonArrayParameter(driver.queries[4], processor.tags, 2);
    await db.destroy();
  });

  it('keeps persistent event projection idempotency, opaque cursors, filters, and retention semantics', async () => {
    const occurredAt = new Date('2026-05-15T13:00:01.000Z');
    const retainedUntil = new Date('2026-06-14T13:00:01.000Z');
    const projectedRow = {
      id: eventId,
      tenant_id: tenantId,
      project_id: projectId,
      sequence: '41',
      event_type: 'workflow.step.completed',
      event_version: 1,
      ordering_key: 'workflow:run-1',
      payload_json: {
        workflowId: 'workflow-1',
        metadata: { region: 'eu' },
      },
      occurred_at: occurredAt,
      recorded_at: new Date('2026-05-15T13:00:02.000Z'),
      projected_at: new Date('2026-05-16T13:00:00.000Z'),
      retained_until: retainedUntil,
    };
    const nextRow = {
      ...projectedRow,
      id: '01890f42-98c4-7cc3-aa5e-0c567f1d3d12',
      sequence: '42',
    };
    const { db, driver } = createRecordingDatabase([
      [projectedRow],
      [projectedRow, nextRow],
      [{ retained_until: new Date('2026-05-15T00:00:00.000Z') }],
    ]);
    const projection = new KyselyRuntimeEventStoreProjection(db, {
      now: () => new Date('2026-05-16T13:00:00.000Z'),
      retainForDays: 30,
    });
    const event = {
      id: eventId,
      tenantId,
      projectId,
      eventType: 'workflow.step.completed',
      eventVersion: 1,
      orderingKey: 'workflow:run-1',
      payload: projectedRow.payload_json,
      occurredAt,
      recordedAt: projectedRow.recorded_at,
    };

    const projected = await projection.project(event);
    const page = await projection.list({
      tenantId,
      projectId,
      eventDomain: 'job',
      workflowId: 'workflow-1',
      metadata: { region: 'eu' },
      limit: 1,
    });

    expect(projected).toMatchObject({ sequence: 41, retainedUntil });
    expect(projected.cursor).toMatch(/^hes_/u);
    expect(projected.cursor).not.toContain(eventId);
    expect(page.events.map((row) => row.sequence)).toEqual([41]);
    expect(page.nextCursor).toBe(projected.cursor);
    expect(driver.queries[1]?.sql.match(/@>/gu)).toHaveLength(4);
    expect(driver.queries[1]?.sql.match(/exists \(/gu)).toHaveLength(2);
    expect(driver.queries[1]?.sql).toContain('"event_type" like');
    expect(driver.queries[1]?.parameters).toContain('job.%');
    expect(driver.queries[1]?.sql).toContain('from jobs');
    expect(driver.queries[1]?.sql).toContain('jobs.tenant_id =');
    expect(driver.queries[1]?.sql).toContain('jobs.project_id =');
    expect(driver.queries[1]?.sql).toContain(`->> 'jobId'`);
    expect(driver.queries[1]?.parameters).toContain(JSON.stringify({ workflowId: 'workflow-1' }));
    expect(driver.queries[1]?.parameters).toContain(JSON.stringify({ metadata: { region: 'eu' } }));
    expect(driver.queries[1]?.parameters).toContain(JSON.stringify({ region: 'eu' }));
    expect(driver.queries[1]?.parameters.filter((parameter) => parameter === tenantId)).toHaveLength(3);
    expect(driver.queries[1]?.parameters.filter((parameter) => parameter === projectId)).toHaveLength(3);

    await expect(projection.list({
      tenantId,
      projectId,
      after: projected.cursor,
      limit: 1,
    })).rejects.toBeInstanceOf(RuntimeEventCursorExpiredError);
    expect(driver.queries).toHaveLength(3);
    await db.destroy();
  });

  it('does not overwrite an existing event payload when projection sees a duplicate', async () => {
    const occurredAt = new Date('2026-05-15T13:00:01.000Z');
    const existingRow = {
      id: eventId,
      tenant_id: tenantId,
      project_id: projectId,
      sequence: '7',
      event_type: 'workflow.step.completed',
      event_version: 1,
      ordering_key: 'workflow:run-1',
      payload_json: { authoritative: true },
      occurred_at: occurredAt,
      recorded_at: occurredAt,
      projected_at: occurredAt,
      retained_until: null,
    };
    const retainedRow = {
      ...existingRow,
      retained_until: new Date('2026-06-14T13:00:01.000Z'),
    };
    const { db, driver } = createRecordingDatabase([[], [existingRow], [retainedRow]]);
    const projection = new KyselyRuntimeEventStoreProjection(db, {
      now: () => new Date('2026-05-16T13:00:00.000Z'),
      retainForDays: 30,
    });

    const duplicate = await projection.project({
      id: eventId,
      tenantId,
      projectId,
      eventType: 'mutated.type',
      eventVersion: 2,
      orderingKey: 'mutated',
      payload: { authoritative: false },
      occurredAt: new Date('2026-05-20T13:00:01.000Z'),
      recordedAt: new Date('2026-05-20T13:00:02.000Z'),
    });

    expect(duplicate).toMatchObject({
      eventType: 'workflow.step.completed',
      eventVersion: 1,
      payload: { authoritative: true },
    });
    expect(driver.queries[2]?.sql).toContain('update "runtime_events"');
    expect(driver.queries[2]?.sql).toContain('"retained_until" is null');
    expect(driver.queries[2]?.parameters).toContainEqual(
      new Date('2026-06-14T13:00:01.000Z'),
    );
    await db.destroy();
  });
});

function createSchedule(): ScheduleRecord {
  return {
    id: scheduleId,
    tenantId,
    projectId,
    name: 'Nightly thumbnail batch',
    description: 'Runs once per night',
    state: 'enabled',
    target: {
      type: 'job',
      request: { priority: 5, metadata: { source: 'schedule' } },
    },
    mode: { type: 'cron', expression: '0 2 * * *', timezone: 'UTC' },
    misfirePolicy: 'fire_once',
    fireIdempotencyKeyPrefix: 'schedule:nightly-thumbnail',
    metadata: { owner: 'ops' },
    createdAt: '2026-05-16T10:00:00.000Z',
    updatedAt: '2026-05-16T10:00:00.000Z',
  };
}

function createBootstrapInput(): BootstrapAdminInput {
  const createdAt = new Date('2026-08-03T08:00:00.000Z');
  const organizationId = '01890f42-98c4-7cc3-aa5e-0c567f1d4e01';
  const userId = '01890f42-98c4-7cc3-aa5e-0c567f1d4e02';

  return {
    tenant: { id: tenantId, slug: 'production-tenant', name: 'Production tenant' },
    organization: {
      id: organizationId,
      slug: 'production-organization',
      name: 'Production organization',
    },
    project: { id: projectId, slug: 'production-project', name: 'Production project' },
    user: {
      id: userId,
      email: 'admin@example.com',
      normalizedEmail: 'admin@example.com',
      displayName: 'Admin',
      passwordHashScrypt: 'scrypt$hash',
      disabledAt: null,
      passwordChangedAt: createdAt,
      createdAt,
      updatedAt: createdAt,
    },
    membership: {
      id: '01890f42-98c4-7cc3-aa5e-0c567f1d4e03',
      userId,
      tenantId,
      projectId,
      permissions: ['admin:read'],
      isDefault: true,
      disabledAt: null,
      createdAt,
      updatedAt: createdAt,
    },
  };
}

function toScheduleRow(schedule: ScheduleRecord) {
  return {
    id: schedule.id,
    tenant_id: schedule.tenantId,
    project_id: schedule.projectId,
    name: schedule.name,
    description: schedule.description,
    state: schedule.state,
    target_json: schedule.target,
    mode_json: schedule.mode,
    misfire_policy: schedule.misfirePolicy,
    fire_idempotency_key_prefix: schedule.fireIdempotencyKeyPrefix,
    metadata_json: schedule.metadata,
    created_at: new Date(schedule.createdAt),
    updated_at: new Date(schedule.updatedAt),
    deleted_at: null,
  };
}

class RecordingConnection implements DatabaseConnection {
  constructor(private readonly driver: RecordingDriver) {}

  async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
    this.driver.queries.push(compiledQuery);
    const rows = this.driver.results.shift() ?? [];
    return { rows: rows as R[] };
  }

  async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
    yield* [] as QueryResult<R>[];
  }
}

class RecordingDriver implements Driver {
  readonly queries: CompiledQuery[] = [];
  readonly results: unknown[][];
  private readonly connection = new RecordingConnection(this);

  constructor(results: readonly (readonly unknown[])[]) {
    this.results = results.map((rows) => [...rows]);
  }

  async init(): Promise<void> {}

  async acquireConnection(): Promise<DatabaseConnection> {
    return this.connection;
  }

  async beginTransaction(): Promise<void> {}

  async commitTransaction(): Promise<void> {}

  async rollbackTransaction(): Promise<void> {}

  async releaseConnection(): Promise<void> {}

  async destroy(): Promise<void> {}
}

function createRecordingDatabase(results: readonly (readonly unknown[])[]) {
  const driver = new RecordingDriver(results);
  const db = new Kysely<HelixDatabase>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (database) => new PostgresIntrospector(database),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });

  return { db, driver };
}

function expectSerializedJsonArrayParameter(
  query: CompiledQuery | undefined,
  value: readonly unknown[],
  expectedOccurrences = 1,
): void {
  expect(query).toBeDefined();
  const parameters = query?.parameters ?? [];
  const serialized = JSON.stringify(value);

  expect(parameters.filter((parameter) => parameter === serialized)).toHaveLength(
    expectedOccurrences,
  );
  expect(parameters.some((parameter) => Array.isArray(parameter))).toBe(false);
}
