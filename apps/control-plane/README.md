# @helix/control-plane

Self-hosted API and control-plane application for customer workspaces, admin operations, browser APIs, and public machine APIs.

## Route topology

- `/` is the authenticated customer workspace for B2B project users. It exposes project-scoped sections for jobs, workflows, processors, schedules, streams, API keys, billing, and project settings.
- `/admin` is the privileged admin/operator interface for tenant, project, user/RBAC, billing, processor, job, workflow, schedule, stream, replay/DLQ, audit, storage, quota, health, and settings operations.
- `/browser/api/v1` is reserved for customer browser APIs that use browser auth, CSRF/origin checks for mutations, and project-scoped permissions.
- `/admin/api/v1` is reserved for privileged admin browser APIs that use browser auth, CSRF/origin checks for mutations, and admin/operator permissions.
- `/api/v1` remains the public machine API namespace for project API keys, agent tokens, workflow/job streams, processors, and SDK clients. Keep it separate from browser-only APIs.

Dangerous controls are visible but gated with blocker reasons until backend safety, permission, audit, and state-machine support exists. Do not present replay, DLQ mutation, processor steering, quota override, storage credential rotation, or billing entitlement override controls as enabled unless their backing safety model exists.

Related decisions:

- `docs/adr/0002-ssr-and-route-data-loading.md` covers React streaming SSR, TanStack Router loaders, and React Query hydration.
- `docs/adr/0003-auth-and-iam-boundaries.md` covers local browser auth, IAM permissions, CSRF/origin checks, and separate machine auth.
- `docs/adr/0007-admin-safety-and-operations-surface.md` covers privileged `/admin` operations and disabled dangerous controls.

## Implemented foundation

- Hono app factory with liveness at `GET /health` and database readiness at `GET /ready`.
- Server-protected `/` customer workspace route rendered by React streaming SSR.
- Server-protected `/admin` route rendered by React streaming SSR.
- Local email/password browser authentication with scrypt password hashing, revocable database sessions, idle and absolute expiry, secure cookie support, and a test-only deterministic provider. No external identity provider is used.
- Idempotent first-administrator bootstrap, administrator-managed local users, and an offline password-reset command.
- Strict browser origin defaults plus double-submit CSRF checks for browser-authenticated mutations.
- TanStack Router routes for `/` and `/admin`.
- React Query route data prefetch plus dehydrated state for client hydration.
- Vite client and SSR entry points.
- Repo-owned SQL migration runner plus tenant/org/project/audit/retention base schema.
- Runtime transactional outbox writer seam for committing durable state changes and scoped outbox events together.
- Runtime outbox publisher service boundary for draining due events to Kafka/Redpanda-style producers with retry.
- Production worker supervisor for Kafka/Redpanda outbox publishing and tenant/project-scoped lease expiry recovery.
- Runtime consumer inbox helpers for event-id dedupe, retryable failed processing, and tenant/project-scoped consumption records.
- Runtime event store projection boundary for tenant/project-scoped event views, opaque cursors, and retention metadata without making projections authoritative state.
- Workflow event stream endpoint `GET /api/v1/workflows/:workflowId/stream` emits retained events as SSE and resumes from opaque cursors; expired cursors return `410 {"error":"retention_expired"}`.
- Job event stream endpoint `GET /api/v1/jobs/stream` multiplexes retained job events with workflow and metadata filters plus cursor resume; expired cursors return `410 {"error":"retention_expired"}`.
- Project API key-authenticated job API for creating/listing/statusing tenant/project-scoped jobs with idempotent creation and runtime outbox events.
- Retry/DLQ job behavior: exhausted failed attempts or expired leases transition jobs to `dead_lettered`, while attempt and lease history remains inspectable.
- Agent token-authenticated processor registration API for outbound processor capability updates with scoped audit events.
- Browser-managed, scoped project API keys and one-time agent registration credentials with hashed-at-rest secrets, revocation, redacted lists, and audit events.
- Persistent delayed, interval, and five-field cron schedule execution with IANA time zones, misfire policy, bounded catch-up, HA-safe fire claims, crash recovery, and retry backoff.
- Workflow checkpoint persistence model for tenant/project-scoped replay audit refs, immutable sequence ordering, and retention targeting metadata.

## Commands

```sh
yarn workspace @helix/control-plane dev
yarn workspace @helix/control-plane build
yarn workspace @helix/control-plane start
yarn workspace @helix/control-plane db:migrate
yarn workspace @helix/control-plane db:migrate:production
yarn workspace @helix/control-plane test
# focused runtime checks:
yarn workspace @helix/control-plane test -- jobs
yarn workspace @helix/control-plane test -- processors
yarn workspace @helix/control-plane test -- outbox
yarn workspace @helix/control-plane test -- inbox
yarn workspace @helix/control-plane test -- event-store
yarn workspace @helix/control-plane test -- workflow-stream
yarn workspace @helix/control-plane test -- job-stream
yarn workspace @helix/control-plane test -- stream-auth
yarn workspace @helix/control-plane test -- streams
yarn workspace @helix/control-plane test -- workflow-checkpoints
# focused browser shell checks:
yarn workspace @helix/control-plane test -- admin-ssr
yarn workspace @helix/control-plane test -- admin-hydration
yarn workspace @helix/control-plane test -- auth
yarn workspace @helix/control-plane test -- control-pane-overview-api
yarn workspace @helix/control-plane test -- action-gating
yarn workspace @helix/control-plane check
yarn workspace @helix/control-plane lint
```

`dev` runs the Vite asset server and uses `/src/entry-client.tsx`. `build` emits a Vite client manifest and hashed browser assets under `dist/client`, plus executable Node server and migration bundles under `dist/server`. `start` reads that manifest, injects the hashed asset URLs into SSR, serves only `/assets/*`, and never exposes `/src`.

For a non-Docker production start, set `NODE_ENV=production`, configure Postgres, Kafka/Redpanda, browser login, `HELIX_SESSION_SECRET`, and `HELIX_TOKEN_SECRET_PEPPER`, run `db:migrate:production`, and then run `start`. The Node entry binds to `HELIX_HOST` (`0.0.0.0` by default) and `PORT` (`3000` by default). It validates `HELIX_ALLOWED_ORIGINS` as a comma-separated list of exact HTTP(S) origins and stops the scheduler, runtime workers, Kafka producer, and database pool on `SIGINT`/`SIGTERM`.

Before the first start, create the initial administrator after applying migrations:

```sh
HELIX_SESSION_SECRET='at-least-32-random-bytes' \
HELIX_BOOTSTRAP_ADMIN_EMAIL='admin@example.com' \
HELIX_BOOTSTRAP_ADMIN_PASSWORD='a-long-unique-passphrase' \
yarn workspace @helix/control-plane auth:bootstrap:production
```

The command exits successfully without modifying credentials when local authentication is already configured. To recover an account, set `HELIX_RESET_PASSWORD_EMAIL` and `HELIX_RESET_PASSWORD`, then run `auth:reset-password:production`; active sessions for that user are revoked.

## Machine credentials

An authenticated project administrator creates, lists, and revokes project keys under `/api-keys`, and agent registration credentials under `/processors`. Creation responses display a secret exactly once; list responses expose only prefixes and metadata. New secrets are stored as versioned, peppered HMAC-SHA256 digests. Legacy PBKDF2 digests are accepted only through a bounded compatibility verifier and should be rotated after upgrade. The corresponding browser APIs require the specific `project_api_keys:*` or `agents:*` permission and CSRF/origin validation.

A new processor exchanges its one-time registration credential without a bearer token:

```sh
curl -X POST http://localhost:3000/api/v1/agents/token \
  -H 'Content-Type: application/json' \
  -d '{"registrationCredential":"hag_<prefix>.<secret>"}'
```

Use the returned short-lived `hat_...` token for processor registration and job polling. Revoking the parent agent invalidates its active tokens.

## Job API

Machine clients authenticate with `Authorization: Bearer <project-api-key>`. Job creation requires `Idempotency-Key`; duplicate creates with the same key return the original job.

```sh
curl -X POST http://localhost:3000/api/v1/jobs \
  -H 'Authorization: Bearer hpx_<prefix>.<secret>' \
  -H 'Idempotency-Key: create-job:client-request-1' \
  -H 'Content-Type: application/json' \
  -d '{"metadata":{"source":"producer-sdk"}}'

curl http://localhost:3000/api/v1/jobs \
  -H 'Authorization: Bearer hpx_<prefix>.<secret>'

curl http://localhost:3000/api/v1/jobs/<job-id> \
  -H 'Authorization: Bearer hpx_<prefix>.<secret>'

curl http://localhost:3000/api/v1/jobs/<job-id>/history \
  -H 'Authorization: Bearer hpx_<prefix>.<secret>'
```

## Processor registration API

Outbound agents authenticate with `Authorization: Bearer <agent-token>`. Processor registration derives tenant, project, and agent identity from the authenticated token; request bodies cannot select another scope. The supported processor SDK performs the initial credential exchange and these lifecycle calls.

```sh
curl -X POST http://localhost:3000/api/v1/processors/register \
  -H 'Authorization: Bearer hat_<prefix>.<secret>' \
  -H 'Content-Type: application/json' \
  -d '{"capabilities":[{"name":"thumbnail","version":"1.2.0"}],"hardware":{"gpu":false,"memoryMb":1024},"region":"us-east-1","routingExplanation":{"eligible":true,"reasons":["registered"],"matchedCapabilities":["thumbnail"],"rejectedConstraints":[],"metadata":{}}}'

curl -X PATCH http://localhost:3000/api/v1/processors/<processor-id>/capabilities \
  -H 'Authorization: Bearer hat_<prefix>.<secret>' \
  -H 'Content-Type: application/json' \
  -d '{"capabilities":[{"name":"video-transcode","version":"2.0.0"}],"routingExplanation":{"eligible":true,"reasons":["updated"],"matchedCapabilities":["video-transcode"],"rejectedConstraints":[],"metadata":{}}}'

curl http://localhost:3000/api/v1/processors \
  -H 'Authorization: Bearer hat_<prefix>.<secret>'
```

## Runtime consumer idempotency

Consumers of Kafka/Redpanda-delivered runtime events must call the runtime inbox helpers before applying platform-side effects. The inbox is keyed by `(consumerName, eventId)`: a processed or in-flight duplicate delivery is skipped for that consumer, while a failed delivery is marked retryable and can be reclaimed on the next delivery. Every inbox row carries `tenantId` and `projectId`; complete/fail updates are scoped by those IDs and must not cross project boundaries.

For tests only, the deterministic browser-auth provider accepts `x-helix-mock-session: dev-session`. Non-test application startup requires the database-backed local authentication provider and never accepts that header.
