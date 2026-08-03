# ADR 0009: Self-hosted Runtime Lifecycle

## Status

Accepted. Supersedes the process-separation requirement in [ADR 0001](./0001-web-and-runtime-topology.md).

## Context

ADR 0001 optimized the initial SaaS topology for independently deployed web, broker, scheduler, and outbox processes. Helix now targets a complete self-hosted installation first. Requiring four application deployments creates avoidable setup and upgrade failure modes while the runtime roles already coordinate exclusively through Postgres and Kafka-compatible infrastructure.

## Decision

- The production `@helix/control-plane` process hosts HTTP/SSR, lease-expiry recovery, workflow/timer maintenance, transactional-outbox publishing, and persistent schedule execution.
- Each runtime loop has an explicit abortable lifecycle. Graceful shutdown stops schedule claims and workers, disconnects the Kafka producer, and only then closes Postgres.
- Runtime correctness never depends on process memory. Postgres remains authoritative; leases, fire claims, idempotency keys, outbox rows, and cursor state make restart recovery explicit.
- Multiple application replicas may run concurrently. Database row locks, scoped uniqueness constraints, and claim tokens provide HA coordination.
- Kafka/Redpanda remains a derived event transport. Broker failure may delay event publication but must not corrupt authoritative job, workflow, or schedule state.
- A future deployment profile may split runtime roles into dedicated processes without changing public APIs or storage semantics.

## Consequences

- A self-hosted operator can run one Helix image plus Postgres and a Kafka-compatible broker.
- Web and worker resource scaling are coupled in the default profile; operators scale the application as one unit.
- Readiness covers authoritative Postgres access. Worker failures are retried and logged rather than making the HTTP process overwrite or abandon durable work.
- Runtime services still require independent tests for crash recovery, idempotency, abort behavior, and multi-instance claims.

## Validation

- Production startup tests build and start the same Node artifact used by Docker Compose.
- Worker tests cover outbox retry, Kafka disconnect, lease recovery, workflow/timer crash recovery, and abortable shutdown.
- Scheduler tests cover concurrent claims, expired-lease recovery, definition changes, retries, misfires, cron time zones, and DST behavior.
- Database migrations enforce tenant/project scope and durable uniqueness for runtime state.

## Stop/rollback point

Stop if an in-process runtime feature requires authoritative in-memory state, cannot be interrupted during shutdown, or cannot coordinate safely with another application replica.
