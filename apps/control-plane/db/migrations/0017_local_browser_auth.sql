alter table organizations
  drop constraint if exists organizations_stytch_organization_id_unique;

alter table organizations
  drop column if exists stytch_organization_id;

create table if not exists local_users (
  id uuid primary key,
  email text not null,
  normalized_email text not null,
  display_name text not null,
  password_hash_scrypt text not null,
  disabled_at timestamptz,
  password_changed_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint local_users_email_not_blank check (btrim(email) <> ''),
  constraint local_users_normalized_email_not_blank check (btrim(normalized_email) <> ''),
  constraint local_users_display_name_not_blank check (btrim(display_name) <> ''),
  constraint local_users_password_hash_not_blank check (btrim(password_hash_scrypt) <> ''),
  constraint local_users_normalized_email_unique unique (normalized_email)
);

create table if not exists user_project_memberships (
  id uuid primary key,
  user_id uuid not null references local_users(id) on delete cascade,
  tenant_id uuid not null references tenants(id) on delete restrict,
  project_id uuid not null,
  permissions_json jsonb not null default '[]'::jsonb,
  is_default boolean not null default false,
  disabled_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint user_project_memberships_project_scope_fk
    foreign key (tenant_id, project_id) references projects(tenant_id, id) on delete restrict,
  constraint user_project_memberships_permissions_is_array
    check (jsonb_typeof(permissions_json) = 'array'),
  constraint user_project_memberships_user_scope_unique
    unique (user_id, tenant_id, project_id),
  constraint user_project_memberships_id_user_unique
    unique (id, user_id)
);

create unique index if not exists user_project_memberships_default_user_unique
  on user_project_memberships (user_id)
  where is_default and disabled_at is null;

create index if not exists user_project_memberships_project_idx
  on user_project_memberships (tenant_id, project_id, user_id)
  where disabled_at is null;

create table if not exists browser_sessions (
  id uuid primary key,
  user_id uuid not null,
  membership_id uuid not null,
  token_hash_sha256 text not null,
  csrf_token_hash_sha256 text not null,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  idle_expires_at timestamptz not null,
  absolute_expires_at timestamptz not null,
  revoked_at timestamptz,
  constraint browser_sessions_membership_user_fk
    foreign key (membership_id, user_id)
    references user_project_memberships(id, user_id)
    on delete cascade,
  constraint browser_sessions_token_hash_not_blank check (btrim(token_hash_sha256) <> ''),
  constraint browser_sessions_csrf_hash_not_blank check (btrim(csrf_token_hash_sha256) <> ''),
  constraint browser_sessions_expiry_order_check
    check (created_at <= idle_expires_at and idle_expires_at <= absolute_expires_at),
  constraint browser_sessions_token_hash_unique unique (token_hash_sha256)
);

create index if not exists browser_sessions_active_lookup_idx
  on browser_sessions (token_hash_sha256, idle_expires_at, absolute_expires_at)
  where revoked_at is null;

create index if not exists browser_sessions_user_active_idx
  on browser_sessions (user_id, created_at desc)
  where revoked_at is null;
