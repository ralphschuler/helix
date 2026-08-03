import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { getDefaultMigrationsDirectory, loadMigrationFiles } from './migrations.js';

describe('schedule soft-delete migration', () => {
  it('adds an active-row tombstone and indexes without deleting execution history', async () => {
    const migrations = await loadMigrationFiles(getDefaultMigrationsDirectory());
    const migration = migrations.find((candidate) => candidate.id === '0020_schedule_soft_delete');

    expect(migration).toBeDefined();
    expect(migration?.sql).toContain('add column if not exists deleted_at timestamptz');
    expect(migration?.sql).toContain('schedules_active_project_created_idx');
    expect(migration?.sql).toContain('schedules_active_evaluation_idx');
    expect(migration?.sql).toContain('where deleted_at is null');
    expect(migration?.sql).not.toMatch(/delete\s+from\s+(schedule_fires|schedule_execution_cursors)/iu);
    expect(migration?.sql).not.toContain('drop table');

    await expect(
      readFile(
        path.join(getDefaultMigrationsDirectory(), '0020_schedule_soft_delete.sql'),
        'utf8',
      ),
    ).resolves.toBe(migration?.sql);
  });
});
