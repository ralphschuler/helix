alter table schedules
  add column if not exists deleted_at timestamptz;

create index if not exists schedules_active_project_created_idx
  on schedules (tenant_id, project_id, created_at, id)
  where deleted_at is null;

create index if not exists schedules_active_evaluation_idx
  on schedules (updated_at, tenant_id, project_id, id)
  where state = 'enabled' and deleted_at is null;
