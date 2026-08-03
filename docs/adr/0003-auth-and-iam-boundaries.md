# ADR 0003: Auth and IAM Boundaries

## Status

Accepted.

## Context

Helix is self-hostable and must separate local browser identity, project-scoped machine access, agent access, platform administration, and permission checks. The installation owns browser users and sessions together with projects, permissions, API tokens, agent identities, and resource authorization in Postgres.

## Decision

- Use local email/password accounts and server-side browser sessions; do not require an external identity provider.
- Bootstrap the first administrator explicitly, then allow only authorized administrators to create additional users. Public registration is disabled.
- Store memory-hard scrypt password hashes and keyed hashes of random session and CSRF tokens. Never store browser credentials or session tokens in plaintext.
- Resolve each browser session through an active user and tenant/project membership so permission changes and account disablement take effect immediately.
- Validate browser sessions server-side before protected SSR/API access.
- Store Helix projects, permissions, API tokens, agent identities, and resource authorization in Helix-controlled Postgres state.
- Use permission-only custom roles for long-term IAM; avoid hard-coded product role names in authorization checks.
- Use hashed project API keys for producer/workflow SDK access.
- Use project-scoped agent registration credentials exchanged for short-lived agent tokens.
- Keep SDK/agent machine auth independent from browser sessions.
- Use deny-by-default CORS, CSRF protection for browser-authenticated mutations, secure cookie defaults where cookies are used, bearer/token auth for machine APIs, and a raw-body Stripe webhook route.

## Rejected options

- Requiring a hosted identity provider for a self-hosted installation.
- Allowing public user registration by default.
- Reusing browser sessions for SDKs or processor agents.
- Hard-coding owner/admin role names as the long-term permission model.
- Allowing cross-tenant or cross-project access by default for internal admin convenience.

## Consequences

- Every durable resource needs tenant scope and project scope where applicable.
- Permission checks must be explicit at public API, admin API, stream, storage, replay, schedule, and agent paths.
- CI uses deterministic local auth repositories and must never require real production secrets.
- Operators must configure an installation-specific session secret and a strong bootstrap password. Re-running bootstrap never overwrites an existing account.
- Agent token expiry and revocation become runtime security requirements before claims ship.

## Validation

- Auth tests cover password verification, session expiry/revocation, CSRF binding, tenant/project isolation, API key scope, agent token expiry/revocation, and permission-only authorization.
- Manual schema review verifies all durable resources carry tenant/project scope where required.
- Security review verifies browser and machine auth paths are separate.

## Stop/rollback point

Stop before production execution features if browser users, API keys, or agents can access another tenant/project, if revocation cannot prevent new claims, or if browser auth becomes required for SDK/agent APIs.
