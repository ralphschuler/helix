import type { ColumnType, GeneratedAlways } from 'kysely';
import type {
  AttemptState,
  BillingStatus,
  ChecksumAlgorithm,
  JobState,
  LeaseState,
  ProcessorHealthStatus,
  ScheduleMisfirePolicy,
  ScheduleState,
  StorageObjectKind,
  StorageProvider,
  WorkflowRunRecord,
  WorkflowStepRecord,
} from '@helix/contracts';

export type TimestampColumn = ColumnType<Date, Date | string | undefined, Date | string>;
export type NullableTimestampColumn = ColumnType<
  Date | null,
  Date | string | null | undefined,
  Date | string | null
>;
export type JsonObject = Record<string, unknown>;
export type JsonColumn = ColumnType<JsonObject, JsonObject | string | undefined, JsonObject | string>;
export type JsonArrayColumn<T> = ColumnType<readonly T[], readonly T[] | string | undefined, readonly T[] | string>;
export type NullableTextColumn = ColumnType<string | null, string | null | undefined, string | null>;
export type DefaultedNumberColumn = ColumnType<number, number | undefined, number>;
export type StringArrayJsonColumn = ColumnType<
  readonly string[],
  readonly string[] | string | undefined,
  readonly string[] | string
>;
export type ProjectStatusColumn = ColumnType<
  'active' | 'archived',
  'active' | 'archived' | undefined,
  'active' | 'archived'
>;

export interface SchemaMigrationsTable {
  id: string;
  checksum_sha256: string;
  applied_at: TimestampColumn;
}

export interface TenantsTable {
  id: string;
  slug: string;
  name: string;
  created_at: TimestampColumn;
  updated_at: TimestampColumn;
}

export interface OrganizationsTable {
  id: string;
  tenant_id: string;
  slug: string;
  name: string;
  created_at: TimestampColumn;
  updated_at: TimestampColumn;
}

export interface LocalUsersTable {
  id: string;
  email: string;
  normalized_email: string;
  display_name: string;
  password_hash_scrypt: string;
  disabled_at: NullableTimestampColumn;
  password_changed_at: TimestampColumn;
  created_at: TimestampColumn;
  updated_at: TimestampColumn;
}

export interface UserProjectMembershipsTable {
  id: string;
  user_id: string;
  tenant_id: string;
  project_id: string;
  permissions_json: StringArrayJsonColumn;
  is_default: ColumnType<boolean, boolean | undefined, boolean>;
  disabled_at: NullableTimestampColumn;
  created_at: TimestampColumn;
  updated_at: TimestampColumn;
}

export interface BrowserSessionsTable {
  id: string;
  user_id: string;
  membership_id: string;
  token_hash_sha256: string;
  csrf_token_hash_sha256: string;
  created_at: TimestampColumn;
  last_seen_at: TimestampColumn;
  idle_expires_at: TimestampColumn;
  absolute_expires_at: TimestampColumn;
  revoked_at: NullableTimestampColumn;
}

export interface ProjectsTable {
  id: string;
  tenant_id: string;
  organization_id: string;
  slug: string;
  name: string;
  status: ProjectStatusColumn;
  created_at: TimestampColumn;
  updated_at: TimestampColumn;
}

export interface AuditEventsTable {
  id: string;
  tenant_id: string;
  project_id: string | null;
  actor_type: string | null;
  actor_id: string | null;
  action: string;
  resource_type: string;
  resource_id: string | null;
  metadata_json: JsonColumn;
  occurred_at: TimestampColumn;
}

export interface CustomRolesTable {
  id: string;
  tenant_id: string;
  slug: string;
  name: string;
  permissions_json: StringArrayJsonColumn;
  disabled_at: NullableTimestampColumn;
  created_at: TimestampColumn;
  updated_at: TimestampColumn;
}

export interface ProjectApiKeysTable {
  id: string;
  tenant_id: string;
  project_id: string;
  name: string;
  key_prefix: string;
  secret_hash_sha256: string;
  permissions_json: StringArrayJsonColumn;
  created_by_type: string;
  created_by_id: string;
  revoked_at: NullableTimestampColumn;
  revoked_by_type: string | null;
  revoked_by_id: string | null;
  created_at: TimestampColumn;
  updated_at: TimestampColumn;
}

export interface AgentsTable {
  id: string;
  tenant_id: string;
  project_id: string;
  name: string;
  credential_prefix: string;
  credential_hash_sha256: string;
  permissions_json: StringArrayJsonColumn;
  created_by_type: string;
  created_by_id: string;
  revoked_at: NullableTimestampColumn;
  revoked_by_type: string | null;
  revoked_by_id: string | null;
  created_at: TimestampColumn;
  updated_at: TimestampColumn;
}

export interface AgentTokensTable {
  id: string;
  tenant_id: string;
  project_id: string;
  agent_id: string;
  token_prefix: string;
  token_hash_sha256: string;
  permissions_json: StringArrayJsonColumn;
  expires_at: TimestampColumn;
  revoked_at: NullableTimestampColumn;
  created_at: TimestampColumn;
}

export type BillingStatusColumn = ColumnType<
  BillingStatus,
  BillingStatus | undefined,
  BillingStatus
>;

export interface BillingStripeCustomersTable {
  id: string;
  tenant_id: string;
  organization_id: string;
  stripe_customer_id: string;
  billing_status: BillingStatusColumn;
  current_subscription_id: string | null;
  created_at: TimestampColumn;
  updated_at: TimestampColumn;
}

export interface BillingStripeWebhookEventsTable {
  stripe_event_id: string;
  tenant_id: string;
  organization_id: string;
  stripe_customer_id: string;
  event_type: string;
  payload_json: JsonColumn;
  processed_at: TimestampColumn;
}

export interface BillingUsageLedgerTable {
  id: string;
  tenant_id: string;
  organization_id: string;
  project_id: string | null;
  usage_type: string;
  quantity: number;
  idempotency_key: string;
  metadata_json: JsonColumn;
  recorded_at: TimestampColumn;
}

export interface RetentionPoliciesTable {
  id: string;
  tenant_id: string;
  project_id: string | null;
  target: string;
  retain_for_days: number;
  created_at: TimestampColumn;
  updated_at: TimestampColumn;
}

export interface RuntimeEventsTable {
  id: string;
  tenant_id: string;
  project_id: string;
  sequence: GeneratedAlways<number | string>;
  event_type: string;
  event_version: number;
  ordering_key: string;
  payload_json: JsonColumn;
  occurred_at: TimestampColumn;
  recorded_at: TimestampColumn;
  projected_at: TimestampColumn;
  retained_until: NullableTimestampColumn;
}

export type ScheduleStateColumn = ColumnType<
  ScheduleState,
  ScheduleState | undefined,
  ScheduleState
>;
export type ScheduleMisfirePolicyColumn = ColumnType<
  ScheduleMisfirePolicy,
  ScheduleMisfirePolicy | undefined,
  ScheduleMisfirePolicy
>;

export interface SchedulesTable {
  id: string;
  tenant_id: string;
  project_id: string;
  name: string;
  description: NullableTextColumn;
  state: ScheduleStateColumn;
  target_json: JsonColumn;
  mode_json: JsonColumn;
  misfire_policy: ScheduleMisfirePolicyColumn;
  fire_idempotency_key_prefix: string;
  metadata_json: JsonColumn;
  created_at: TimestampColumn;
  updated_at: TimestampColumn;
  deleted_at: NullableTimestampColumn;
}

export interface ScheduleExecutionCursorsTable {
  tenant_id: string;
  project_id: string;
  schedule_id: string;
  definition_fingerprint_sha256: string;
  definition_updated_at: TimestampColumn;
  evaluated_through: TimestampColumn;
  created_at: TimestampColumn;
  updated_at: TimestampColumn;
}

export type ScheduleFireState =
  | 'pending'
  | 'claimed'
  | 'retry_wait'
  | 'completed'
  | 'failed'
  | 'superseded';
export type ScheduleFireStateColumn = ColumnType<
  ScheduleFireState,
  ScheduleFireState | undefined,
  ScheduleFireState
>;

export interface ScheduleFiresTable {
  id: string;
  tenant_id: string;
  project_id: string;
  schedule_id: string;
  definition_fingerprint_sha256: string;
  scheduled_for: TimestampColumn;
  fire_idempotency_key: string;
  target_json: JsonColumn;
  state: ScheduleFireStateColumn;
  attempt_count: DefaultedNumberColumn;
  next_attempt_at: TimestampColumn;
  claim_owner: NullableTextColumn;
  claim_token: NullableTextColumn;
  claimed_at: NullableTimestampColumn;
  lease_expires_at: NullableTimestampColumn;
  completed_at: NullableTimestampColumn;
  failed_at: NullableTimestampColumn;
  last_error: NullableTextColumn;
  created_at: TimestampColumn;
  updated_at: TimestampColumn;
}

export type RuntimeOutboxStatus = 'pending' | 'published' | 'failed';
export type RuntimeOutboxStatusColumn = ColumnType<
  RuntimeOutboxStatus,
  RuntimeOutboxStatus | undefined,
  RuntimeOutboxStatus
>;

export interface RuntimeOutboxTable {
  id: string;
  tenant_id: string;
  project_id: string;
  event_id: string;
  topic: string;
  partition_key: string;
  status: RuntimeOutboxStatusColumn;
  publish_attempts: DefaultedNumberColumn;
  next_attempt_at: TimestampColumn;
  published_at: NullableTimestampColumn;
  last_error: NullableTextColumn;
  created_at: TimestampColumn;
  updated_at: TimestampColumn;
}

export type RuntimeInboxStatus = 'processing' | 'processed' | 'failed';
export type RuntimeInboxStatusColumn = ColumnType<
  RuntimeInboxStatus,
  RuntimeInboxStatus | undefined,
  RuntimeInboxStatus
>;

export interface RuntimeInboxTable {
  id: string;
  consumer_name: string;
  event_id: string;
  tenant_id: string;
  project_id: string;
  status: RuntimeInboxStatusColumn;
  processing_started_at: TimestampColumn;
  processed_at: NullableTimestampColumn;
  attempt_count: DefaultedNumberColumn;
  last_error: NullableTextColumn;
  updated_at: TimestampColumn;
}

export type JobStateColumn = ColumnType<JobState, JobState | undefined, JobState>;
export type AttemptStateColumn = ColumnType<AttemptState, AttemptState | undefined, AttemptState>;
export type LeaseStateColumn = ColumnType<LeaseState, LeaseState | undefined, LeaseState>;
export type WorkflowRunStateColumn = ColumnType<
  WorkflowRunRecord['state'],
  WorkflowRunRecord['state'] | undefined,
  WorkflowRunRecord['state']
>;
export type WorkflowStepStateColumn = ColumnType<
  WorkflowStepRecord['state'],
  WorkflowStepRecord['state'] | undefined,
  WorkflowStepRecord['state']
>;
export type WorkflowStepTypeColumn = ColumnType<
  WorkflowStepRecord['type'],
  WorkflowStepRecord['type'] | undefined,
  WorkflowStepRecord['type']
>;
export type ProcessorHealthStatusColumn = ColumnType<
  ProcessorHealthStatus | null,
  ProcessorHealthStatus | null | undefined,
  ProcessorHealthStatus | null
>;
export type StorageObjectKindColumn = ColumnType<
  StorageObjectKind,
  StorageObjectKind | undefined,
  StorageObjectKind
>;
export type StorageProviderColumn = ColumnType<
  StorageProvider,
  StorageProvider | undefined,
  StorageProvider
>;
export type ChecksumAlgorithmColumn = ColumnType<
  ChecksumAlgorithm,
  ChecksumAlgorithm | undefined,
  ChecksumAlgorithm
>;

export interface WorkflowDefinitionsTable {
  id: string;
  tenant_id: string;
  project_id: string;
  slug: string;
  name: string;
  description: NullableTextColumn;
  draft_graph_json: JsonColumn;
  metadata_json: JsonColumn;
  created_at: TimestampColumn;
  updated_at: TimestampColumn;
}

export interface WorkflowVersionsTable {
  id: string;
  tenant_id: string;
  project_id: string;
  workflow_id: string;
  version_number: number;
  graph_json: JsonColumn;
  metadata_json: JsonColumn;
  published_at: TimestampColumn;
  created_at: TimestampColumn;
}

export interface WorkflowRunsTable {
  id: string;
  tenant_id: string;
  project_id: string;
  workflow_id: string;
  workflow_version_id: string;
  state: WorkflowRunStateColumn;
  idempotency_key: string;
  created_at: TimestampColumn;
  updated_at: TimestampColumn;
}

export interface WorkflowStepsTable {
  id: string;
  tenant_id: string;
  project_id: string;
  workflow_id: string;
  workflow_version_id: string;
  run_id: string;
  step_id: string;
  type: WorkflowStepTypeColumn;
  state: WorkflowStepStateColumn;
  job_id: NullableTextColumn;
  metadata_json: JsonColumn;
  created_at: TimestampColumn;
  updated_at: TimestampColumn;
}

export interface WorkflowStepDependenciesTable {
  tenant_id: string;
  project_id: string;
  workflow_id: string;
  workflow_version_id: string;
  run_id: string;
  from_step_id: string;
  to_step_id: string;
  created_at: TimestampColumn;
}

export interface WorkflowCheckpointsTable {
  id: string;
  tenant_id: string;
  project_id: string;
  workflow_id: string;
  workflow_version_id: string;
  run_id: string;
  step_id: string;
  sequence: number;
  payload_ref: string;
  state_digest: string;
  metadata_json: JsonColumn;
  retained_until: NullableTimestampColumn;
  created_at: TimestampColumn;
}

export interface StorageObjectMetadataTable {
  id: string;
  tenant_id: string;
  project_id: string;
  kind: StorageObjectKindColumn;
  provider: StorageProviderColumn;
  uri: string;
  bucket: NullableTextColumn;
  object_key: string;
  version_id: NullableTextColumn;
  content_type: string;
  content_length_bytes: number;
  checksum_algorithm: ChecksumAlgorithmColumn;
  checksum_hex: string;
  metadata_json: JsonColumn;
  retained_until: NullableTimestampColumn;
  created_at: TimestampColumn;
}

export interface JobsTable {
  id: string;
  tenant_id: string;
  project_id: string;
  state: JobStateColumn;
  priority: DefaultedNumberColumn;
  max_attempts: DefaultedNumberColumn;
  attempt_count: DefaultedNumberColumn;
  ready_at: TimestampColumn;
  idempotency_key: NullableTextColumn;
  constraints_json: JsonColumn;
  metadata_json: JsonColumn;
  created_at: TimestampColumn;
  updated_at: TimestampColumn;
  finished_at: NullableTimestampColumn;
}

export interface JobAttemptsTable {
  id: string;
  tenant_id: string;
  project_id: string;
  job_id: string;
  attempt_number: number;
  state: AttemptStateColumn;
  agent_id: NullableTextColumn;
  started_at: TimestampColumn;
  finished_at: NullableTimestampColumn;
  failure_code: NullableTextColumn;
  failure_message: NullableTextColumn;
  created_at: TimestampColumn;
  updated_at: TimestampColumn;
}

export interface JobLeasesTable {
  id: string;
  tenant_id: string;
  project_id: string;
  job_id: string;
  attempt_id: string;
  agent_id: string;
  state: LeaseStateColumn;
  acquired_at: TimestampColumn;
  expires_at: TimestampColumn;
  last_heartbeat_at: TimestampColumn;
  released_at: NullableTimestampColumn;
  expired_at: NullableTimestampColumn;
  canceled_at: NullableTimestampColumn;
  created_at: TimestampColumn;
  updated_at: TimestampColumn;
}

export interface ProcessorRegistrationsTable {
  id: string;
  tenant_id: string;
  project_id: string;
  agent_id: string;
  capabilities_json: JsonColumn;
  hardware_json: JsonColumn;
  region: string;
  labels_json: JsonColumn;
  tags_json: JsonArrayColumn<string>;
  routing_explanation_json: JsonColumn;
  last_heartbeat_at: NullableTimestampColumn;
  health_status: ProcessorHealthStatusColumn;
  created_at: TimestampColumn;
  updated_at: TimestampColumn;
}

export interface HelixDatabase {
  _schema_migrations: SchemaMigrationsTable;
  tenants: TenantsTable;
  organizations: OrganizationsTable;
  projects: ProjectsTable;
  local_users: LocalUsersTable;
  user_project_memberships: UserProjectMembershipsTable;
  browser_sessions: BrowserSessionsTable;
  audit_events: AuditEventsTable;
  retention_policies: RetentionPoliciesTable;
  custom_roles: CustomRolesTable;
  project_api_keys: ProjectApiKeysTable;
  agents: AgentsTable;
  agent_tokens: AgentTokensTable;
  billing_stripe_customers: BillingStripeCustomersTable;
  billing_stripe_webhook_events: BillingStripeWebhookEventsTable;
  billing_usage_ledger: BillingUsageLedgerTable;
  workflow_definitions: WorkflowDefinitionsTable;
  workflow_versions: WorkflowVersionsTable;
  workflow_runs: WorkflowRunsTable;
  workflow_steps: WorkflowStepsTable;
  workflow_step_dependencies: WorkflowStepDependenciesTable;
  workflow_checkpoints: WorkflowCheckpointsTable;
  storage_object_metadata: StorageObjectMetadataTable;
  jobs: JobsTable;
  job_attempts: JobAttemptsTable;
  job_leases: JobLeasesTable;
  processor_registrations: ProcessorRegistrationsTable;
  schedules: SchedulesTable;
  schedule_execution_cursors: ScheduleExecutionCursorsTable;
  schedule_fires: ScheduleFiresTable;
  runtime_events: RuntimeEventsTable;
  runtime_outbox: RuntimeOutboxTable;
  runtime_inbox: RuntimeInboxTable;
}
