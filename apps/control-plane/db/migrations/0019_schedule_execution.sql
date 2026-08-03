create table if not exists schedule_execution_cursors (
  tenant_id uuid not null,
  project_id uuid not null,
  schedule_id uuid not null,
  definition_fingerprint_sha256 text not null,
  definition_updated_at timestamptz not null,
  evaluated_through timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, project_id, schedule_id),
  constraint schedule_execution_cursors_schedule_scope_fk
    foreign key (tenant_id, project_id, schedule_id)
    references schedules(tenant_id, project_id, id)
    on delete cascade,
  constraint schedule_execution_cursors_fingerprint_check
    check (definition_fingerprint_sha256 ~ '^[a-f0-9]{64}$')
);

create index if not exists schedule_execution_cursors_evaluation_idx
  on schedule_execution_cursors (evaluated_through, tenant_id, project_id, schedule_id);

create table if not exists schedule_fires (
  id uuid primary key,
  tenant_id uuid not null,
  project_id uuid not null,
  schedule_id uuid not null,
  definition_fingerprint_sha256 text not null,
  scheduled_for timestamptz not null,
  fire_idempotency_key text not null,
  target_json jsonb not null,
  state text not null default 'pending',
  attempt_count integer not null default 0,
  next_attempt_at timestamptz not null,
  claim_owner text,
  claim_token uuid,
  claimed_at timestamptz,
  lease_expires_at timestamptz,
  completed_at timestamptz,
  failed_at timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint schedule_fires_schedule_scope_fk
    foreign key (tenant_id, project_id, schedule_id)
    references schedules(tenant_id, project_id, id)
    on delete cascade,
  constraint schedule_fires_scope_id_unique unique (tenant_id, project_id, id),
  constraint schedule_fires_schedule_occurrence_unique
    unique (tenant_id, project_id, schedule_id, definition_fingerprint_sha256, scheduled_for),
  constraint schedule_fires_idempotency_key_unique
    unique (tenant_id, project_id, fire_idempotency_key),
  constraint schedule_fires_fingerprint_check
    check (definition_fingerprint_sha256 ~ '^[a-f0-9]{64}$'),
  constraint schedule_fires_idempotency_key_not_blank
    check (btrim(fire_idempotency_key) <> '' and length(fire_idempotency_key) <= 255),
  constraint schedule_fires_target_is_object check (jsonb_typeof(target_json) = 'object'),
  constraint schedule_fires_state_check
    check (state in ('pending', 'claimed', 'retry_wait', 'completed', 'failed', 'superseded')),
  constraint schedule_fires_attempt_count_check check (attempt_count >= 0),
  constraint schedule_fires_claim_fields_check check (
    (
      state = 'claimed'
      and claim_owner is not null
      and btrim(claim_owner) <> ''
      and claim_token is not null
      and claimed_at is not null
      and lease_expires_at is not null
      and lease_expires_at > claimed_at
    )
    or (
      state <> 'claimed'
      and claim_owner is null
      and claim_token is null
      and claimed_at is null
      and lease_expires_at is null
    )
  ),
  constraint schedule_fires_terminal_timestamp_check check (
    (state = 'completed' and completed_at is not null and failed_at is null)
    or (state = 'failed' and failed_at is not null and completed_at is null)
    or (state not in ('completed', 'failed') and completed_at is null and failed_at is null)
  )
);

create index if not exists schedule_fires_due_claim_idx
  on schedule_fires (next_attempt_at, scheduled_for, created_at, id)
  where state in ('pending', 'retry_wait');

create index if not exists schedule_fires_expired_claim_idx
  on schedule_fires (lease_expires_at, scheduled_for, id)
  where state = 'claimed';

create index if not exists schedule_fires_project_history_idx
  on schedule_fires (tenant_id, project_id, scheduled_for desc, id desc);

create index if not exists schedule_fires_schedule_history_idx
  on schedule_fires (tenant_id, project_id, schedule_id, scheduled_for desc, id desc);
