import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  getDefaultMigrationsDirectory,
  loadMigrationFiles,
  migrateDatabase,
  type MigrationStore,
} from './migrations.ts';

class RecordingMigrationStore implements MigrationStore {
  readonly applied = new Map<string, string>();
  readonly executedSql: string[] = [];
  ensured = false;

  async ensureMigrationTable(): Promise<void> {
    this.ensured = true;
  }

  async listAppliedMigrations(): Promise<Map<string, string>> {
    return new Map(this.applied);
  }

  async applyMigration(id: string, checksumSha256: string, sql: string): Promise<void> {
    this.executedSql.push(sql);
    this.applied.set(id, checksumSha256);
  }
}

describe('database migration runner', () => {
  it('applies pending SQL migrations in filename order and skips them on rerun', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'helix-migrations-'));
    try {
      await writeFile(path.join(dir, '0002_second.sql'), 'select 2;\n');
      await writeFile(path.join(dir, '0001_first.sql'), 'select 1;\n');
      await writeFile(path.join(dir, 'README.md'), 'ignored\n');

      const store = new RecordingMigrationStore();
      const firstRun = await migrateDatabase(store, await loadMigrationFiles(dir));
      const secondRun = await migrateDatabase(store, await loadMigrationFiles(dir));

      expect(store.ensured).toBe(true);
      expect(firstRun.applied).toEqual(['0001_first', '0002_second']);
      expect(firstRun.skipped).toEqual([]);
      expect(secondRun.applied).toEqual([]);
      expect(secondRun.skipped).toEqual(['0001_first', '0002_second']);
      expect(store.executedSql).toEqual(['select 1;\n', 'select 2;\n']);
      expect(store.applied.get('0001_first')).toMatch(/^[a-f0-9]{64}$/u);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects an already-applied migration when its checksum changed', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'helix-migrations-'));
    try {
      await writeFile(path.join(dir, '0001_first.sql'), 'select 1;\n');
      const store = new RecordingMigrationStore();
      store.applied.set('0001_first', '0'.repeat(64));

      await expect(migrateDatabase(store, await loadMigrationFiles(dir))).rejects.toThrow(
        /checksum mismatch for applied migration 0001_first/u,
      );
      expect(store.executedSql).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('ships a base SQL migration with tenant/project-scoped foundation tables', async () => {
    const migrations = await loadMigrationFiles(getDefaultMigrationsDirectory());
    const baseMigration = migrations.find((migration) => migration.id === '0001_base_tenant_project_schema');

    expect(baseMigration).toBeDefined();
    expect(baseMigration?.sql).toContain('create table if not exists tenants');
    expect(baseMigration?.sql).toContain('create table if not exists organizations');
    expect(baseMigration?.sql).toContain('create table if not exists projects');
    expect(baseMigration?.sql).toContain('create table if not exists audit_events');
    expect(baseMigration?.sql).toContain('create table if not exists retention_policies');
    expect(baseMigration?.sql).toMatch(/projects[\s\S]*tenant_id uuid not null/u);
    expect(baseMigration?.sql).toMatch(/audit_events[\s\S]*tenant_id uuid not null[\s\S]*project_id uuid/u);
    expect(baseMigration?.sql).toMatch(/retention_policies[\s\S]*tenant_id uuid not null[\s\S]*project_id uuid/u);

    await expect(readFile(path.join(getDefaultMigrationsDirectory(), '0001_base_tenant_project_schema.sql'), 'utf8')).resolves.toBe(baseMigration?.sql);
  });

  it('ships local user, membership, and browser session auth without external identity state', async () => {
    const migrations = await loadMigrationFiles(getDefaultMigrationsDirectory());
    const authMigration = migrations.find(
      (migration) => migration.id === '0017_local_browser_auth',
    );

    expect(authMigration).toBeDefined();
    expect(authMigration?.sql).toContain('create table if not exists local_users');
    expect(authMigration?.sql).toContain(
      'create table if not exists user_project_memberships',
    );
    expect(authMigration?.sql).toContain('create table if not exists browser_sessions');
    expect(authMigration?.sql).toContain('password_hash_scrypt text not null');
    expect(authMigration?.sql).toContain('token_hash_sha256 text not null');
    expect(authMigration?.sql).toContain('csrf_token_hash_sha256 text not null');
    expect(authMigration?.sql).toContain('browser_sessions_membership_user_fk');
    expect(authMigration?.sql).toContain('user_project_memberships_project_scope_fk');
    expect(authMigration?.sql).toContain('drop column if exists stytch_organization_id');
    expect(authMigration?.sql).not.toContain('plain_password');
    expect(authMigration?.sql).not.toContain('session_token text');

    await expect(
      readFile(
        path.join(getDefaultMigrationsDirectory(), '0017_local_browser_auth.sql'),
        'utf8',
      ),
    ).resolves.toBe(authMigration?.sql);
  });

  it('ships runtime event persistence schema with scoped outbox and inbox primitives', async () => {
    const migrations = await loadMigrationFiles(getDefaultMigrationsDirectory());
    const runtimeMigration = migrations.find(
      (migration) => migration.id === '0005_runtime_event_persistence',
    );

    expect(runtimeMigration).toBeDefined();
    expect(runtimeMigration?.sql).toContain('create table if not exists runtime_events');
    expect(runtimeMigration?.sql).toContain('create table if not exists runtime_outbox');
    expect(runtimeMigration?.sql).toContain('create table if not exists runtime_inbox');
    expect(runtimeMigration?.sql).toMatch(/runtime_events[\s\S]*tenant_id uuid not null[\s\S]*project_id uuid not null/u);
    expect(runtimeMigration?.sql).toMatch(/runtime_events[\s\S]*id uuid primary key/u);
    expect(runtimeMigration?.sql).toMatch(/runtime_events[\s\S]*event_type text not null[\s\S]*event_version integer not null[\s\S]*ordering_key text not null/u);
    expect(runtimeMigration?.sql).toContain('runtime_events_project_scope_fk');
    expect(runtimeMigration?.sql).toContain('runtime_events_scope_id_unique');
    expect(runtimeMigration?.sql).toContain("payload_json jsonb not null default '{}'::jsonb");
    expect(runtimeMigration?.sql).toContain('runtime_events_payload_is_object');
    expect(runtimeMigration?.sql).toMatch(/runtime_outbox[\s\S]*tenant_id uuid not null[\s\S]*project_id uuid not null[\s\S]*event_id uuid not null/u);
    expect(runtimeMigration?.sql).toContain('runtime_outbox_event_scope_fk');
    expect(runtimeMigration?.sql).toContain('runtime_outbox_event_unique');
    expect(runtimeMigration?.sql).toContain('partition_key text not null');
    expect(runtimeMigration?.sql).toContain('runtime_outbox_pending_idx');
    expect(runtimeMigration?.sql).toMatch(/runtime_inbox[\s\S]*consumer_name text not null[\s\S]*event_id uuid not null[\s\S]*tenant_id uuid not null[\s\S]*project_id uuid not null/u);
    expect(runtimeMigration?.sql).toContain('runtime_inbox_event_scope_fk');
    expect(runtimeMigration?.sql).toContain('runtime_inbox_consumer_event_unique');
    expect(runtimeMigration?.sql).toContain("status text not null default 'processing'");

    await expect(
      readFile(path.join(getDefaultMigrationsDirectory(), '0005_runtime_event_persistence.sql'), 'utf8'),
    ).resolves.toBe(runtimeMigration?.sql);
  });

  it('ships job, attempt, and lease schema with scoped audit history foundations', async () => {
    const migrations = await loadMigrationFiles(getDefaultMigrationsDirectory());
    const jobMigration = migrations.find(
      (migration) => migration.id === '0006_job_attempt_lease_schema',
    );

    expect(jobMigration).toBeDefined();
    expect(jobMigration?.sql).toContain('create table if not exists jobs');
    expect(jobMigration?.sql).toContain('create table if not exists job_attempts');
    expect(jobMigration?.sql).toContain('create table if not exists job_leases');
    expect(jobMigration?.sql).toMatch(/jobs[\s\S]*tenant_id uuid not null[\s\S]*project_id uuid not null/u);
    expect(jobMigration?.sql).toContain('jobs_project_scope_fk');
    expect(jobMigration?.sql).toContain("jobs_state_check check (state in ('queued', 'running', 'retrying', 'completed', 'failed', 'dead_lettered', 'canceled'))");
    expect(jobMigration?.sql).toContain("constraints_json jsonb not null default '{}'::jsonb");
    expect(jobMigration?.sql).toContain("metadata_json jsonb not null default '{}'::jsonb");
    expect(jobMigration?.sql).toContain('jobs_scope_id_unique');
    expect(jobMigration?.sql).toContain('jobs_idempotency_key_unique');
    expect(jobMigration?.sql).toMatch(/job_attempts[\s\S]*tenant_id uuid not null[\s\S]*project_id uuid not null[\s\S]*job_id uuid not null/u);
    expect(jobMigration?.sql).toContain('job_attempts_job_scope_fk');
    expect(jobMigration?.sql).toContain('job_attempts_agent_scope_fk');
    expect(jobMigration?.sql).toContain("job_attempts_state_check check (state in ('running', 'completed', 'failed', 'expired', 'canceled'))");
    expect(jobMigration?.sql).toContain('job_attempts_job_attempt_number_unique');
    expect(jobMigration?.sql).toContain('job_attempts_job_id_id_unique');
    expect(jobMigration?.sql).toMatch(/job_leases[\s\S]*tenant_id uuid not null[\s\S]*project_id uuid not null[\s\S]*job_id uuid not null[\s\S]*attempt_id uuid not null/u);
    expect(jobMigration?.sql).toContain('canceled_at timestamptz');
    expect(jobMigration?.sql).toContain('job_leases_attempt_job_scope_fk');
    expect(jobMigration?.sql).toContain('job_leases_agent_scope_fk');
    expect(jobMigration?.sql).toContain("job_leases_state_check check (state in ('active', 'released', 'expired', 'canceled'))");
    expect(jobMigration?.sql).toContain('job_leases_terminal_state_timestamp_check');
    expect(jobMigration?.sql).toContain('job_leases_active_attempt_unique');
    expect(jobMigration?.sql).toContain('job_leases_project_history_idx');
    expect(jobMigration?.sql).not.toContain('payload_bytes');

    await expect(
      readFile(path.join(getDefaultMigrationsDirectory(), '0006_job_attempt_lease_schema.sql'), 'utf8'),
    ).resolves.toBe(jobMigration?.sql);
  });

  it('ships storage object metadata schema with scoped object refs and checksum metadata', async () => {
    const migrations = await loadMigrationFiles(getDefaultMigrationsDirectory());
    const storageMigration = migrations.find(
      (migration) => migration.id === '0016_storage_object_metadata_schema',
    );

    expect(storageMigration).toBeDefined();
    expect(storageMigration?.sql).toContain('create table if not exists storage_object_metadata');
    expect(storageMigration?.sql).toMatch(/storage_object_metadata[\s\S]*tenant_id uuid not null[\s\S]*project_id uuid not null/u);
    expect(storageMigration?.sql).toContain('storage_object_metadata_project_scope_fk');
    expect(storageMigration?.sql).toContain('storage_object_metadata_scope_id_unique');
    expect(storageMigration?.sql).toContain("kind text not null");
    expect(storageMigration?.sql).toContain("provider text not null");
    expect(storageMigration?.sql).toContain("uri text not null");
    expect(storageMigration?.sql).toContain("object_key text not null");
    expect(storageMigration?.sql).toContain("content_type text not null");
    expect(storageMigration?.sql).toContain("content_length_bytes bigint not null");
    expect(storageMigration?.sql).toContain("checksum_algorithm text not null");
    expect(storageMigration?.sql).toContain("checksum_hex text not null");
    expect(storageMigration?.sql).toContain("metadata_json jsonb not null default '{}'::jsonb");
    expect(storageMigration?.sql).toContain('storage_object_metadata_metadata_is_object');
    expect(storageMigration?.sql).toContain('storage_object_metadata_scope_kind_created_idx');
    expect(storageMigration?.sql).not.toContain('payload_bytes');
    expect(storageMigration?.sql).not.toMatch(/\b(body|blob_bytes|raw_payload)\b/u);

    await expect(
      readFile(path.join(getDefaultMigrationsDirectory(), '0016_storage_object_metadata_schema.sql'), 'utf8'),
    ).resolves.toBe(storageMigration?.sql);
  });

  it('ships waiting signal workflow step state migration', async () => {
    const migrations = await loadMigrationFiles(getDefaultMigrationsDirectory());
    const signalMigration = migrations.find(
      (migration) => migration.id === '0011_workflow_waiting_signal_state',
    );

    expect(signalMigration).toBeDefined();
    expect(signalMigration?.sql).toContain('workflow_steps_state_check');
    expect(signalMigration?.sql).toContain('waiting_for_signal');

    await expect(
      readFile(path.join(getDefaultMigrationsDirectory(), '0011_workflow_waiting_signal_state.sql'), 'utf8'),
    ).resolves.toBe(signalMigration?.sql);
  });

  it('ships waiting timer workflow step state migration', async () => {
    const migrations = await loadMigrationFiles(getDefaultMigrationsDirectory());
    const timerMigration = migrations.find(
      (migration) => migration.id === '0012_workflow_waiting_timer_state',
    );

    expect(timerMigration).toBeDefined();
    expect(timerMigration?.sql).toContain('workflow_steps_state_check');
    expect(timerMigration?.sql).toContain('waiting_for_timer');

    await expect(
      readFile(path.join(getDefaultMigrationsDirectory(), '0012_workflow_waiting_timer_state.sql'), 'utf8'),
    ).resolves.toBe(timerMigration?.sql);
  });

  it('ships paused workflow run state migration', async () => {
    const migrations = await loadMigrationFiles(getDefaultMigrationsDirectory());
    const pauseMigration = migrations.find(
      (migration) => migration.id === '0013_workflow_run_paused_state',
    );

    expect(pauseMigration).toBeDefined();
    expect(pauseMigration?.sql).toContain('workflow_runs_state_check');
    expect(pauseMigration?.sql).toContain("'paused'");

    await expect(
      readFile(path.join(getDefaultMigrationsDirectory(), '0013_workflow_run_paused_state.sql'), 'utf8'),
    ).resolves.toBe(pauseMigration?.sql);
  });

  it('ships processor registry schema with scoped capabilities and routing explanations', async () => {
    const migrations = await loadMigrationFiles(getDefaultMigrationsDirectory());
    const processorMigration = migrations.find(
      (migration) => migration.id === '0008_processor_registry_schema',
    );

    expect(processorMigration).toBeDefined();
    expect(processorMigration?.sql).toContain('create table if not exists processor_registrations');
    expect(processorMigration?.sql).toMatch(/processor_registrations[\s\S]*tenant_id uuid not null[\s\S]*project_id uuid not null[\s\S]*agent_id uuid not null/u);
    expect(processorMigration?.sql).toContain('processor_registrations_project_scope_fk');
    expect(processorMigration?.sql).toContain('processor_registrations_agent_scope_fk');
    expect(processorMigration?.sql).toContain('capabilities_json jsonb not null');
    expect(processorMigration?.sql).toContain('hardware_json jsonb not null');
    expect(processorMigration?.sql).toContain('region text not null');
    expect(processorMigration?.sql).toContain("labels_json jsonb not null default '{}'::jsonb");
    expect(processorMigration?.sql).toContain("tags_json jsonb not null default '[]'::jsonb");
    expect(processorMigration?.sql).toContain("routing_explanation_json jsonb not null default '{}'::jsonb");
    expect(processorMigration?.sql).toContain('processor_registrations_capabilities_items_array');
    expect(processorMigration?.sql).toContain('processor_registrations_capabilities_items_non_empty');
    expect(processorMigration?.sql).toContain('processor_registrations_capabilities_items_shape');
    expect(processorMigration?.sql).toContain('processor_registrations_hardware_is_object');
    expect(processorMigration?.sql).toContain('processor_registrations_hardware_gpu_boolean');
    expect(processorMigration?.sql).toContain('processor_registrations_hardware_memory_number');
    expect(processorMigration?.sql).toContain('processor_registrations_labels_is_object');
    expect(processorMigration?.sql).toContain('processor_registrations_tags_is_array');
    expect(processorMigration?.sql).toContain('processor_registrations_routing_explanation_is_object');
    expect(processorMigration?.sql).toContain('processor_registrations_agent_unique');
    expect(processorMigration?.sql).toContain('processor_registrations_project_region_idx');
    expect(processorMigration?.sql).not.toContain('credential_hash_sha256');
    expect(processorMigration?.sql).not.toContain('token_hash_sha256');

    await expect(
      readFile(path.join(getDefaultMigrationsDirectory(), '0008_processor_registry_schema.sql'), 'utf8'),
    ).resolves.toBe(processorMigration?.sql);
  });

  it('ships workflow definition and version schema with immutable published snapshots and run version refs', async () => {
    const migrations = await loadMigrationFiles(getDefaultMigrationsDirectory());
    const workflowMigration = migrations.find(
      (migration) => migration.id === '0007_workflow_definition_version_schema',
    );

    expect(workflowMigration).toBeDefined();
    expect(workflowMigration?.sql).toContain('create table if not exists workflow_definitions');
    expect(workflowMigration?.sql).toContain('create table if not exists workflow_versions');
    expect(workflowMigration?.sql).toContain('create table if not exists workflow_runs');
    expect(workflowMigration?.sql).toMatch(/workflow_definitions[\s\S]*tenant_id uuid not null[\s\S]*project_id uuid not null/u);
    expect(workflowMigration?.sql).toContain('workflow_definitions_project_scope_fk');
    expect(workflowMigration?.sql).toContain('draft_graph_json jsonb not null');
    expect(workflowMigration?.sql).toContain('workflow_versions_workflow_scope_fk');
    expect(workflowMigration?.sql).toContain('workflow_versions_number_unique');
    expect(workflowMigration?.sql).toContain('workflow_versions_graph_is_object');
    expect(workflowMigration?.sql).toContain('workflow_runs_version_scope_fk');
    expect(workflowMigration?.sql).toContain('workflow_runs_version_matches_workflow_fk');
    expect(workflowMigration?.sql).toContain('workflow_runs_idempotency_key_unique unique (tenant_id, project_id, workflow_id, idempotency_key)');
    expect(workflowMigration?.sql).not.toContain('payload_bytes');

    await expect(
      readFile(path.join(getDefaultMigrationsDirectory(), '0007_workflow_definition_version_schema.sql'), 'utf8'),
    ).resolves.toBe(workflowMigration?.sql);
  });

  it('ships custom role disable migration for safe soft-disable semantics', async () => {
    const migrations = await loadMigrationFiles(getDefaultMigrationsDirectory());
    const customRoleDisableMigration = migrations.find(
      (migration) => migration.id === '0004_custom_role_disable',
    );

    expect(customRoleDisableMigration).toBeDefined();
    expect(customRoleDisableMigration?.sql).toContain(
      'alter table custom_roles add column if not exists disabled_at timestamptz',
    );
    expect(customRoleDisableMigration?.sql).toContain('custom_roles_active_tenant_slug_idx');

    await expect(
      readFile(path.join(getDefaultMigrationsDirectory(), '0004_custom_role_disable.sql'), 'utf8'),
    ).resolves.toBe(customRoleDisableMigration?.sql);
  });

  it('ships billing schema with org-scoped Stripe mapping, webhook idempotency, and usage ledger rows', async () => {
    const migrations = await loadMigrationFiles(getDefaultMigrationsDirectory());
    const billingMigration = migrations.find((migration) => migration.id === '0003_billing_schema');

    expect(billingMigration).toBeDefined();
    expect(billingMigration?.sql).toContain('create table if not exists billing_stripe_customers');
    expect(billingMigration?.sql).toContain('create table if not exists billing_stripe_webhook_events');
    expect(billingMigration?.sql).toContain('create table if not exists billing_usage_ledger');
    expect(billingMigration?.sql).toMatch(/billing_stripe_customers[\s\S]*tenant_id uuid not null[\s\S]*organization_id uuid not null/u);
    expect(billingMigration?.sql).toMatch(/billing_stripe_webhook_events[\s\S]*stripe_event_id text primary key/u);
    expect(billingMigration?.sql).toMatch(/billing_usage_ledger[\s\S]*tenant_id uuid not null[\s\S]*organization_id uuid not null/u);
    expect(billingMigration?.sql).toContain('billing_usage_ledger_idempotency_unique');
    expect(billingMigration?.sql).not.toContain('stripe_secret');

    await expect(readFile(path.join(getDefaultMigrationsDirectory(), '0003_billing_schema.sql'), 'utf8')).resolves.toBe(billingMigration?.sql);
  });

  it('ships IAM, API key, and agent token schema with project scope and hashed secrets only', async () => {
    const migrations = await loadMigrationFiles(getDefaultMigrationsDirectory());
    const iamMigration = migrations.find((migration) => migration.id === '0002_permission_iam_agent_tokens');

    expect(iamMigration).toBeDefined();
    expect(iamMigration?.sql).toContain('create table if not exists custom_roles');
    expect(iamMigration?.sql).toContain('create table if not exists project_api_keys');
    expect(iamMigration?.sql).toContain('create table if not exists agents');
    expect(iamMigration?.sql).toContain('create table if not exists agent_tokens');
    expect(iamMigration?.sql).toMatch(/project_api_keys[\s\S]*tenant_id uuid not null[\s\S]*project_id uuid not null/u);
    expect(iamMigration?.sql).toMatch(/agents[\s\S]*tenant_id uuid not null[\s\S]*project_id uuid not null/u);
    expect(iamMigration?.sql).toMatch(/agent_tokens[\s\S]*expires_at timestamptz not null/u);
    expect(iamMigration?.sql).toContain('secret_hash_sha256');
    expect(iamMigration?.sql).toContain('credential_hash_sha256');
    expect(iamMigration?.sql).toContain('token_hash_sha256');
    expect(iamMigration?.sql).not.toContain('plain_secret');
    expect(iamMigration?.sql).not.toContain('token_material');

    await expect(readFile(path.join(getDefaultMigrationsDirectory(), '0002_permission_iam_agent_tokens.sql'), 'utf8')).resolves.toBe(iamMigration?.sql);
  });

  it('accepts versioned HMAC machine-credential hashes while retaining legacy hashes for upgrade', async () => {
    const migrations = await loadMigrationFiles(getDefaultMigrationsDirectory());
    const hashMigration = migrations.find(
      (migration) => migration.id === '0021_versioned_machine_credential_hashes',
    );

    expect(hashMigration).toBeDefined();
    expect(hashMigration?.sql).toContain('project_api_keys_secret_hash_sha256_check');
    expect(hashMigration?.sql).toContain('agents_credential_hash_sha256_check');
    expect(hashMigration?.sql).toContain('agent_tokens_token_hash_sha256_check');
    expect(hashMigration?.sql.match(/hmac-sha256/gu)).toHaveLength(3);
    expect(hashMigration?.sql).toContain('(hmac-sha256:)?[a-f0-9]{64}');

    await expect(readFile(
      path.join(
        getDefaultMigrationsDirectory(),
        '0021_versioned_machine_credential_hashes.sql',
      ),
      'utf8',
    )).resolves.toBe(hashMigration?.sql);
  });
});
