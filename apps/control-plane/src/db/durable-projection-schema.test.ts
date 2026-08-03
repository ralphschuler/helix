import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type { Insertable, Selectable } from 'kysely';
import { describe, expect, it } from 'vitest';

import { getDefaultMigrationsDirectory, loadMigrationFiles } from './migrations.js';
import type { HelixDatabase } from './schema.js';

describe('durable schedule and event projection schema', () => {
  it('ships migration 0018 with scoped schedules and replay projection fields', async () => {
    const migrations = await loadMigrationFiles(getDefaultMigrationsDirectory());
    const migration = migrations.find(
      (candidate) => candidate.id === '0018_schedule_and_event_projection_persistence',
    );

    expect(migration).toBeDefined();
    expect(migration?.sql).toContain('create table if not exists schedules');
    expect(migration?.sql).toContain('schedules_project_scope_fk');
    expect(migration?.sql).toContain('schedules_scope_id_unique');
    expect(migration?.sql).toContain('target_json jsonb not null');
    expect(migration?.sql).toContain('mode_json jsonb not null');
    expect(migration?.sql).toContain('fire_idempotency_key_prefix text not null');
    expect(migration?.sql).toContain('add column if not exists sequence bigint generated always as identity');
    expect(migration?.sql).toContain('add column if not exists projected_at timestamptz');
    expect(migration?.sql).toContain('add column if not exists retained_until timestamptz');
    expect(migration?.sql).toContain('runtime_events_project_sequence_idx');

    await expect(
      readFile(
        path.join(
          getDefaultMigrationsDirectory(),
          '0018_schedule_and_event_projection_persistence.sql',
        ),
        'utf8',
      ),
    ).resolves.toBe(migration?.sql);
  });

  it('models every schedule record field and database-generated event projection state', () => {
    const schedule: Insertable<HelixDatabase['schedules']> = {
      id: '01890f42-98c4-7cc3-aa5e-0c567f1d4a03',
      tenant_id: '01890f42-98c4-7cc3-8a5e-0c567f1d3a77',
      project_id: '01890f42-98c4-7cc3-9a5e-0c567f1d3a78',
      name: 'Nightly thumbnail batch',
      description: 'Runs once per night',
      state: 'enabled',
      target_json: {
        type: 'job',
        request: { priority: 5, metadata: { source: 'schedule' } },
      },
      mode_json: { type: 'cron', expression: '0 2 * * *', timezone: 'UTC' },
      misfire_policy: 'fire_once',
      fire_idempotency_key_prefix: 'schedule:nightly-thumbnail',
      metadata_json: { owner: 'ops' },
      created_at: new Date('2026-05-16T10:00:00.000Z'),
      updated_at: new Date('2026-05-16T10:00:00.000Z'),
      deleted_at: null,
    };
    const projectedEvent: Selectable<HelixDatabase['runtime_events']> = {
      id: '01890f42-98c4-7cc3-aa5e-0c567f1d3d11',
      tenant_id: schedule.tenant_id,
      project_id: schedule.project_id,
      sequence: '9007199254740991',
      event_type: 'workflow.step.completed',
      event_version: 1,
      ordering_key: 'workflow:run-1',
      payload_json: { workflowId: 'workflow-1' },
      occurred_at: new Date('2026-05-16T10:00:00.000Z'),
      recorded_at: new Date('2026-05-16T10:00:01.000Z'),
      projected_at: new Date('2026-05-16T10:00:02.000Z'),
      retained_until: null,
    };

    expect(schedule.fire_idempotency_key_prefix).toBe('schedule:nightly-thumbnail');
    expect(schedule.deleted_at).toBeNull();
    expect(projectedEvent.sequence).toBe('9007199254740991');
    expect(projectedEvent.projected_at).toBeInstanceOf(Date);
  });
});
