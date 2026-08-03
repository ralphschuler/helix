# `@helix/processor-sdk`

Agent-token client for Helix processors. It implements processor registration and health,
job claim/lease heartbeat/progress/complete/fail, and an optional abortable polling worker.
All request and response payloads use the schemas from `@helix/contracts`.

## Initial token exchange

An administrator creates an agent registration credential once. Exchange it for the
short-lived token used by the processor client; the exchange request deliberately sends
no bearer token.

```ts
import {
  createAgentTokenProvider,
  HelixProcessorClient,
} from '@helix/processor-sdk';

const agentToken = createAgentTokenProvider({
  baseUrl: 'http://localhost:3000',
  registrationCredential: process.env.HELIX_AGENT_REGISTRATION_CREDENTIAL!,
});

const helix = new HelixProcessorClient({
  baseUrl: 'http://localhost:3000',
  agentToken,
});
```

The provider exchanges lazily, caches the short-lived token, coalesces concurrent refreshes,
and refreshes 60 seconds before expiry by default. Configure the margin with
`refreshBeforeExpiryMs`. If an early refresh fails transiently, the provider uses the cached
token until its actual expiry. For a one-shot exchange, call
`exchangeAgentRegistrationCredential` directly. Exchange requests always remove
`Authorization` headers supplied through either header option.

## Manual lifecycle

```ts
import { HelixProcessorClient } from '@helix/processor-sdk';

const helix = new HelixProcessorClient({
  baseUrl: 'http://localhost:3000',
  agentToken: process.env.HELIX_AGENT_TOKEN!,
});

const { claim, rejection } = await helix.claim({ leaseTtlSeconds: 300 });

if (claim) {
  await helix.progress(claim, { percent: 50, message: 'Rendering' });
  await helix.heartbeat(claim, { leaseTtlSeconds: 300 });

  try {
    // Process claim.job here.
    await helix.complete(claim);
  } catch (error) {
    await helix.fail(claim, {
      failureCode: 'render_failed',
      failureMessage: error instanceof Error ? error.message : 'Unknown failure',
    });
  }
} else if (rejection) {
  console.warn(rejection.reason, rejection.explanation);
}
```

`agentToken` may be any async function for token rotation. Every operation accepts a custom
`AbortSignal`; `JobAttemptHandle` can be used instead of passing the full claim.

Processor registry calls are available as `register`, `heartbeatProcessor`,
`updateCapabilities`, and `listProcessors`. A standard processor credential needs
`agents:register` and `agents:claim`. `listProcessors` additionally requires `agents:read` and
is not part of the worker lifecycle.

## Polling worker

```ts
const abort = new AbortController();

await helix.poll(
  async (claim, context) => {
    await context.progress({ percent: 10, message: 'Started' });
    // Process claim.job. Returning successfully completes the attempt.
  },
  {
    signal: abort.signal,
    leaseTtlSeconds: 300,
    idleDelayMs: 1_000,
    onRejection: (rejection) => console.warn(rejection.reason),
    onError: (error) => console.error(error),
  },
);
```

The poller completes an attempt when the handler resolves. When the handler throws, it
fails the attempt with `processor_handler_failed` (customize with `failureCode` or
`mapFailure`). Aborting stops cleanly and leaves an in-flight attempt for lease recovery.
Claim errors stop the loop by default; set `stopOnClaimError: false` for a daemon that
retries after `errorDelayMs`. `maxJobs` is useful for bounded workers and tests.

API, network, request-validation, and response-validation failures have distinct exported
error classes. `HelixApiError` preserves the HTTP status, Helix error code, details, and
raw response body.
