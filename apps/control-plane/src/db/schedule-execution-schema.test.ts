import type { Insertable, Selectable } from 'kysely';
import { describe, expect, it } from 'vitest';

import type { HelixDatabase } from './schema.js';

describe('schedule execution Kysely schema', () => {
  it('models a scoped durable cursor and a leased fire snapshot', () => {
    const timestamp = new Date('2026-05-16T10:00:00.000Z');
    const cursor: Insertable<HelixDatabase['schedule_execution_cursors']> = {
      tenant_id: '01890f42-98c4-7cc3-8a5e-0c567f1d3a77',
      project_id: '01890f42-98c4-7cc3-9a5e-0c567f1d3a78',
      schedule_id: '01890f42-98c4-7cc3-aa5e-0c567f1d3a79',
      definition_fingerprint_sha256: 'a'.repeat(64),
      definition_updated_at: timestamp,
      evaluated_through: timestamp,
    };
    const fire: Selectable<HelixDatabase['schedule_fires']> = {
      id: '01890f42-98c4-7cc3-aa5e-0c567f1d3a80',
      tenant_id: cursor.tenant_id,
      project_id: cursor.project_id,
      schedule_id: cursor.schedule_id,
      definition_fingerprint_sha256: cursor.definition_fingerprint_sha256,
      scheduled_for: timestamp,
      fire_idempotency_key: `schedule:job:${cursor.schedule_id}:2026-05-16T10:00:00.000Z`,
      target_json: { type: 'job', request: { priority: 2 } },
      state: 'claimed',
      attempt_count: 2,
      next_attempt_at: timestamp,
      claim_owner: 'scheduler-a',
      claim_token: '01890f42-98c4-7cc3-aa5e-0c567f1d3a81',
      claimed_at: timestamp,
      lease_expires_at: new Date('2026-05-16T10:01:00.000Z'),
      completed_at: null,
      failed_at: null,
      last_error: null,
      created_at: timestamp,
      updated_at: timestamp,
    };

    expect(fire.tenant_id).toBe(cursor.tenant_id);
    expect(fire.project_id).toBe(cursor.project_id);
    expect(fire.schedule_id).toBe(cursor.schedule_id);
    expect(fire.state).toBe('claimed');
    expect(fire.target_json).toMatchObject({ type: 'job' });
  });
});
