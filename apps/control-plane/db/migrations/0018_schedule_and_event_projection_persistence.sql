create table if not exists schedules (
  id uuid primary key,
  tenant_id uuid not null,
  project_id uuid not null,
  name text not null,
  description text,
  state text not null default 'enabled',
  target_json jsonb not null,
  mode_json jsonb not null,
  misfire_policy text not null default 'skip',
  fire_idempotency_key_prefix text not null,
  metadata_json jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint schedules_project_scope_fk foreign key (tenant_id, project_id) references projects(tenant_id, id) on delete restrict,
  constraint schedules_name_not_blank check (btrim(name) <> ''),
  constraint schedules_description_not_blank check (description is null or btrim(description) <> ''),
  constraint schedules_state_check check (state in ('enabled', 'disabled')),
  constraint schedules_target_is_object check (jsonb_typeof(target_json) = 'object'),
  constraint schedules_mode_is_object check (jsonb_typeof(mode_json) = 'object'),
  constraint schedules_misfire_policy_check check (misfire_policy in ('skip', 'fire_once', 'catch_up')),
  constraint schedules_fire_idempotency_key_prefix_not_blank check (btrim(fire_idempotency_key_prefix) <> ''),
  constraint schedules_metadata_is_object check (jsonb_typeof(metadata_json) = 'object'),
  constraint schedules_scope_id_unique unique (tenant_id, project_id, id)
);

create index if not exists schedules_project_created_idx
  on schedules (tenant_id, project_id, created_at, id);

create index if not exists schedules_enabled_project_idx
  on schedules (tenant_id, project_id, updated_at, id)
  where state = 'enabled';

alter table runtime_events
  add column if not exists sequence bigint generated always as identity;

alter table runtime_events
  add column if not exists projected_at timestamptz;

alter table runtime_events
  add column if not exists retained_until timestamptz;

update runtime_events
set projected_at = recorded_at
where projected_at is null;

alter table runtime_events
  alter column projected_at set default now();

alter table runtime_events
  alter column projected_at set not null;

create unique index if not exists runtime_events_sequence_unique
  on runtime_events (sequence);

create index if not exists runtime_events_project_sequence_idx
  on runtime_events (tenant_id, project_id, sequence);

create index if not exists runtime_events_retained_until_idx
  on runtime_events (retained_until)
  where retained_until is not null;
