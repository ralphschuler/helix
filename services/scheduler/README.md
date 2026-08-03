# @helix/scheduler

Scheduling policy and deterministic evaluation test library. The production self-hosted executor is wired into `@helix/control-plane`, where it can transact against the authoritative Postgres schedule, cursor, and fire tables.

## Evaluation safety model

- Scheduler instances acquire an observable evaluation lease before scanning due schedules.
- A busy lease makes the contending instance skip that pass instead of enqueueing work.
- Enqueue writes still use a durable idempotency key per schedule fire: `${fireIdempotencyKeyPrefix}:${fireTime}`.
- Clock skew tolerance is explicit. `clockSkewToleranceMs` extends the due cutoff by the documented tolerance; default is `0`.
- This library's in-memory evaluator covers the original delayed-schedule model. The production executor supports delayed, interval, and five-field cron schedules with IANA time zones, DST handling, misfire policies, bounded catch-up, persistent claim leases, crash recovery, and retry backoff.

The control-plane process starts that executor automatically after migrations. Multiple application replicas may run it concurrently: Postgres row locks, fire uniqueness constraints, and per-fire claim tokens prevent duplicate activation.
