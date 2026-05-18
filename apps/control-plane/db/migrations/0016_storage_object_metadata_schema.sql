create table if not exists storage_object_metadata (
  id uuid primary key,
  tenant_id uuid not null,
  project_id uuid not null,
  kind text not null,
  provider text not null,
  uri text not null,
  bucket text,
  object_key text not null,
  version_id text,
  content_type text not null,
  content_length_bytes bigint not null,
  checksum_algorithm text not null,
  checksum_hex text not null,
  metadata_json jsonb not null default '{}'::jsonb,
  retained_until timestamptz,
  created_at timestamptz not null default now(),
  constraint storage_object_metadata_project_scope_fk foreign key (tenant_id, project_id) references projects(tenant_id, id) on delete restrict,
  constraint storage_object_metadata_scope_id_unique unique (tenant_id, project_id, id),
  constraint storage_object_metadata_kind_check check (kind in ('payload', 'artifact', 'log', 'checkpoint')),
  constraint storage_object_metadata_provider_check check (provider in ('s3', 'gcs', 'azure_blob', 'filesystem', 'external')),
  constraint storage_object_metadata_checksum_algorithm_check check (checksum_algorithm in ('sha256')),
  constraint storage_object_metadata_checksum_hex_check check (checksum_hex ~ '^[a-f0-9]{64}$'),
  constraint storage_object_metadata_content_length_check check (content_length_bytes >= 0),
  constraint storage_object_metadata_metadata_is_object check (jsonb_typeof(metadata_json) = 'object')
);

create index if not exists storage_object_metadata_scope_kind_created_idx
  on storage_object_metadata (tenant_id, project_id, kind, created_at desc);

create index if not exists storage_object_metadata_retention_idx
  on storage_object_metadata (tenant_id, project_id, retained_until)
  where retained_until is not null;
