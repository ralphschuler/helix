import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { getDefaultMigrationsDirectory, loadMigrationFiles } from './migrations.js';

describe('schedule execution migration', () => {
  it('ships HA-safe cursors, unique fires, claim leases, and retry indexes', async () => {
    const migrations = await loadMigrationFiles(getDefaultMigrationsDirectory());
    const migration = migrations.find((candidate) => candidate.id === '0019_schedule_execution');

    expect(migration).toBeDefined();
    expect(migration?.sql).toContain('create table if not exists schedule_execution_cursors');
    expect(migration?.sql).toContain('schedule_execution_cursors_schedule_scope_fk');
    expect(migration?.sql).toContain('definition_fingerprint_sha256 text not null');
    expect(migration?.sql).toContain('evaluated_through timestamptz not null');
    expect(migration?.sql).toContain('create table if not exists schedule_fires');
    expect(migration?.sql).toContain('schedule_fires_schedule_scope_fk');
    expect(migration?.sql).toContain('schedule_fires_schedule_occurrence_unique');
    expect(migration?.sql).toContain('schedule_fires_idempotency_key_unique');
    expect(migration?.sql).toContain('target_json jsonb not null');
    expect(migration?.sql).toContain("state in ('pending', 'claimed', 'retry_wait', 'completed', 'failed', 'superseded')");
    expect(migration?.sql).toContain('claim_token uuid');
    expect(migration?.sql).toContain('lease_expires_at timestamptz');
    expect(migration?.sql).toContain('schedule_fires_claim_fields_check');
    expect(migration?.sql).toContain('schedule_fires_due_claim_idx');
    expect(migration?.sql).toContain('schedule_fires_expired_claim_idx');
    expect(migration?.sql).toContain("where state in ('pending', 'retry_wait')");
    expect(migration?.sql).toContain("where state = 'claimed'");
    expect(migration?.sql).not.toContain('payload_bytes');
    expect(migration?.sql).not.toContain('secret');

    await expect(
      readFile(path.join(getDefaultMigrationsDirectory(), '0019_schedule_execution.sql'), 'utf8'),
    ).resolves.toBe(migration?.sql);
  });
});
