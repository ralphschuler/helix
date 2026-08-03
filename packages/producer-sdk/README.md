# `@helix/producer-sdk`

Typed client for the project-key Helix v1 API. It covers jobs, workflow definitions and
runs, schedules, and the authenticated SSE event endpoints. Request and response bodies
are checked with `@helix/contracts` so contract drift fails visibly at the SDK boundary.

## Create a job

```ts
import { HelixProducerClient } from '@helix/producer-sdk';

const helix = new HelixProducerClient({
  baseUrl: 'http://localhost:3000',
  apiKey: process.env.HELIX_PROJECT_API_KEY!,
});

const { job } = await helix.jobs.create(
  {
    priority: 10,
    maxAttempts: 3,
    constraints: { capability: 'thumbnail' },
    metadata: { assetId: 'asset-42' },
  },
  { idempotencyKey: 'thumbnail:asset-42' },
);
```

`apiKey` can also be an async function, which is useful when a host application rotates
credentials. A custom `fetch`, default headers, and an `AbortSignal` per request are
supported.

## Workflows and schedules

```ts
const { workflow } = await helix.workflows.create({
  slug: 'review-and-publish',
  name: 'Review and publish',
  draftGraph: {
    nodes: [
      { id: 'render', type: 'job' },
      { id: 'approve', type: 'approval' },
      { id: 'done', type: 'completion' },
    ],
    edges: [
      { from: 'render', to: 'approve' },
      { from: 'approve', to: 'done' },
    ],
  },
});

await helix.workflows.publish(workflow.id);
await helix.workflows.startRun(workflow.id, {}, {
  idempotencyKey: 'review-run:asset-42',
});

await helix.schedules.create({
  name: 'Nightly review',
  target: { type: 'workflow', workflowId: workflow.id, request: {} },
  mode: { type: 'cron', expression: '0 2 * * *', timezone: 'Europe/Berlin' },
  fireIdempotencyKeyPrefix: 'nightly-review',
});
```

The three API groups expose the existing v1 operations: create/list/get/history for jobs;
create/list/get/update/publish and run, signal, approval operations for workflows; and full
schedule CRUD.

## Runtime events

```ts
let cursor: string | undefined;

for await (const event of helix.jobs.stream({
  cursor,
  workflowId: workflow.id,
  metadata: { assetId: 'asset-42' },
})) {
  cursor = event.cursor;
  console.log(event.type, event.payload);
}
```

The endpoint first replays retained events after `cursor`, then keeps the SSE connection
open for new events and server keepalives. `limit` controls each bounded replay/poll batch
(up to 500); it does not close the stream after that many events. Pass an `AbortSignal` in
the options to stop externally, or break out of the loop to cancel the response body.
Reconnect with the last `event.cursor` after a network interruption. Workflow-scoped events
are available through `helix.workflows.stream(workflowId, options)`.

## Errors

- `HelixRequestValidationError`: invalid local input; no request was sent.
- `HelixApiError`: non-2xx response, with `status`, stable `code`, `details`, and the raw
  response body.
- `HelixNetworkError`: the request could not reach Helix.
- `HelixResponseValidationError`: a successful response did not match the shared contract.
- `HelixSseError`: malformed SSE or runtime-event data.
