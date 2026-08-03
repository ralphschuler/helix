import { describe, expect, it } from 'vitest';
import type { AuthContext } from '@helix/contracts';

import { InMemoryRuntimeEventStoreProjection } from './features/runtime/event-store.js';
import { InMemoryWorkflowRepository, WorkflowService } from './features/workflows/workflow-service.js';
import { createApp, type ApiAuthProvider } from './server/app.js';
import { readSseUntil } from './test-support/sse.js';

const tenantId = '01890f42-98c4-7cc3-8a5e-0c567f1d3a77';
const projectId = '01890f42-98c4-7cc3-9a5e-0c567f1d3a78';
const workflowId = '01890f42-98c4-7cc3-aa5e-0c567f1d3d10';
const otherWorkflowId = '01890f42-98c4-7cc3-aa5e-0c567f1d3d11';
const jobId = '01890f42-98c4-7cc3-aa5e-0c567f1d3d20';

const authContext: AuthContext = {
  tenantId,
  projectId,
  principal: { type: 'api_key', id: 'project-api-key-1' },
  permissions: ['workflows:read', 'jobs:read'],
};

function createFixedApiAuthProvider(auth: AuthContext | null): ApiAuthProvider {
  return {
    async authenticate(request) {
      return request.headers.get('authorization') === 'Bearer valid-project-token' ? auth : null;
    },
  };
}

async function createWorkflowService(): Promise<WorkflowService> {
  const repository = new InMemoryWorkflowRepository();
  await repository.createWorkflow({
    workflow: {
      id: workflowId,
      tenantId,
      projectId,
      slug: 'invoice-approval',
      name: 'Invoice Approval',
      description: null,
      draftGraph: { nodes: [{ id: 'review' }], edges: [] },
      metadata: {},
      createdAt: '2026-05-15T13:00:00.000Z',
      updatedAt: '2026-05-15T13:00:00.000Z',
    },
  });

  return new WorkflowService({
    repository,
    generateId: () => { throw new Error('No test ID left.'); },
    now: () => new Date('2026-05-15T13:00:00.000Z'),
  });
}

function workflowEvent(sequence: number, suffix: string, targetWorkflowId = workflowId) {
  return {
    tenantId,
    projectId,
    id: `01890f42-98c4-7cc3-aa5e-0c567f1d3d${suffix}`,
    eventType: 'workflow.step.completed',
    eventVersion: 1,
    orderingKey: `workflow:${targetWorkflowId}`,
    payload: { workflowId: targetWorkflowId, stepId: `step-${sequence}` },
    occurredAt: new Date(`2026-05-15T13:00:0${sequence}.000Z`),
    recordedAt: new Date(`2026-05-15T13:00:1${sequence}.000Z`),
  };
}

function jobEvent(sequence: number, payload: Record<string, unknown>, occurredAt = `2026-05-15T13:00:0${sequence}.000Z`) {
  return {
    tenantId,
    projectId,
    id: `01890f42-98c4-7cc3-aa5e-0c567f1d3e${sequence.toString().padStart(2, '0')}`,
    eventType: 'job.state.changed',
    eventVersion: 1,
    orderingKey: `job:${payload.jobId ?? jobId}`,
    payload,
    occurredAt: new Date(occurredAt),
    recordedAt: new Date(`2026-05-15T13:00:1${sequence}.000Z`),
  };
}

function cursorFrom(body: string): string {
  const cursor = body.match(/^id: (.+)$/m)?.[1];
  if (cursor === undefined) throw new Error(`Missing SSE cursor in ${body}`);
  return cursor;
}

describe('stream reconnect behavior', () => {
  it('keeps polling after an empty backlog and emits later events in bounded scoped batches', async () => {
    const eventStore = new InMemoryRuntimeEventStoreProjection();
    const limits: number[] = [];
    let wakePoll: (() => void) | undefined;
    let markSleepStarted: (() => void) | undefined;
    const sleepStarted = new Promise<void>((resolve) => {
      markSleepStarted = resolve;
    });
    const app = createApp({
      apiAuthProvider: createFixedApiAuthProvider(authContext),
      runtimeEventStore: {
        project: (event) => eventStore.project(event),
        async list(input) {
          limits.push(input.limit);
          return eventStore.list(input);
        },
      },
      runtimeEventStream: {
        pollIntervalMs: 10,
        heartbeatIntervalMs: 1_000,
        async sleep(_durationMs, signal) {
          markSleepStarted?.();
          await new Promise<void>((resolve, reject) => {
            wakePoll = resolve;
            signal?.addEventListener(
              'abort',
              () => reject(new DOMException('Aborted', 'AbortError')),
              { once: true },
            );
          });
        },
      },
    });
    const response = await app.request('/api/v1/jobs/stream?limit=1', {
      headers: { authorization: 'Bearer valid-project-token' },
    });

    await sleepStarted;
    await eventStore.project({
      ...jobEvent(1, { jobId: 'other-job' }),
      tenantId: '01890f42-98c4-7cc3-8a5e-0c567f1d3991',
      projectId: '01890f42-98c4-7cc3-9a5e-0c567f1d3992',
    });
    await eventStore.project(jobEvent(2, { jobId: 'live-job-1' }));
    await eventStore.project(jobEvent(3, { jobId: 'live-job-2' }));
    wakePoll?.();
    const body = await readSseUntil(
      response,
      (value) => value.includes('live-job-2'),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('x-accel-buffering')).toBe('no');
    expect(body).toContain('live-job-1');
    expect(body).toContain('live-job-2');
    expect(body).not.toContain('other-job');
    expect(limits.length).toBeGreaterThanOrEqual(3);
    expect(limits.every((limit) => limit === 1)).toBe(true);
  });

  it('sends keepalive comments and stops an idle poll immediately on request abort', async () => {
    const eventStore = new InMemoryRuntimeEventStoreProjection();
    const requestController = new AbortController();
    let currentTime = 0;
    let sleeps = 0;
    let idleSignal: AbortSignal | undefined;
    let markIdleSleepStarted: (() => void) | undefined;
    const idleSleepStarted = new Promise<void>((resolve) => {
      markIdleSleepStarted = resolve;
    });
    const app = createApp({
      apiAuthProvider: createFixedApiAuthProvider(authContext),
      runtimeEventStore: eventStore,
      runtimeEventStream: {
        pollIntervalMs: 10,
        heartbeatIntervalMs: 10,
        now: () => currentTime,
        async sleep(durationMs, signal) {
          sleeps += 1;
          idleSignal = signal;

          if (sleeps === 1) {
            currentTime += durationMs;
            return;
          }

          markIdleSleepStarted?.();
          await new Promise<void>((_resolve, reject) => {
            signal?.addEventListener(
              'abort',
              () => reject(new DOMException('Aborted', 'AbortError')),
              { once: true },
            );
          });
        },
      },
    });
    const response = await app.request('/api/v1/jobs/stream', {
      headers: { authorization: 'Bearer valid-project-token' },
      signal: requestController.signal,
    });
    const reader = response.body?.getReader();

    if (reader === undefined) {
      throw new Error('Expected an SSE response body.');
    }

    const heartbeat = await reader.read();
    expect(new TextDecoder().decode(heartbeat.value)).toBe(': helix keepalive\n\n');
    await idleSleepStarted;
    requestController.abort();
    await expect(reader.read()).resolves.toMatchObject({ done: true });
    expect(idleSignal?.aborted).toBe(true);
    reader.releaseLock();
  });

  it('recovers missed workflow events after a client disconnects and reconnects with the last cursor', async () => {
    const eventStore = new InMemoryRuntimeEventStoreProjection();
    await eventStore.project(workflowEvent(1, '31'));
    await eventStore.project(workflowEvent(2, '32'));
    const app = createApp({
      apiAuthProvider: createFixedApiAuthProvider(authContext),
      workflowService: await createWorkflowService(),
      runtimeEventStore: eventStore,
    });

    const disconnectedResponse = await app.request(`/api/v1/workflows/${workflowId}/stream?limit=1`, {
      headers: { authorization: 'Bearer valid-project-token' },
    });
    const disconnectedBody = await readSseUntil(
      disconnectedResponse,
      (body) => body.includes('"stepId":"step-1"'),
    );
    const cursor = cursorFrom(disconnectedBody);
    await eventStore.project(workflowEvent(3, '33'));

    const reconnectedResponse = await app.request(`/api/v1/workflows/${workflowId}/stream?cursor=${encodeURIComponent(cursor)}`, {
      headers: { authorization: 'Bearer valid-project-token' },
    });
    const reconnectedBody = await readSseUntil(
      reconnectedResponse,
      (body) => body.includes('"stepId":"step-3"'),
    );

    expect(disconnectedResponse.status).toBe(200);
    expect(disconnectedBody).toContain('"stepId":"step-1"');
    expect(reconnectedResponse.status).toBe(200);
    expect(reconnectedBody).toContain('"stepId":"step-2"');
    expect(reconnectedBody).toContain('"stepId":"step-3"');
    expect(reconnectedBody).not.toContain('"stepId":"step-1"');
  });

  it('preserves job stream filters when reconnecting from a cursor', async () => {
    const eventStore = new InMemoryRuntimeEventStoreProjection();
    await eventStore.project(jobEvent(1, { jobId, workflowId, metadata: { queue: 'render', region: 'iad' } }));
    await eventStore.project(jobEvent(2, { jobId: '01890f42-98c4-7cc3-aa5e-0c567f1d3d21', workflowId, metadata: { queue: 'export', region: 'iad' } }));
    await eventStore.project(jobEvent(3, { jobId: '01890f42-98c4-7cc3-aa5e-0c567f1d3d22', workflowId: otherWorkflowId, metadata: { queue: 'render', region: 'iad' } }));
    await eventStore.project(jobEvent(4, { jobId: '01890f42-98c4-7cc3-aa5e-0c567f1d3d23', workflowId, metadata: { queue: 'render', region: 'iad' } }));
    const app = createApp({ apiAuthProvider: createFixedApiAuthProvider(authContext), runtimeEventStore: eventStore });

    const firstResponse = await app.request(`/api/v1/jobs/stream?workflowId=${workflowId}&metadata.queue=render&limit=1`, {
      headers: { authorization: 'Bearer valid-project-token' },
    });
    const cursor = cursorFrom(await readSseUntil(
      firstResponse,
      (body) => body.includes('event: job.state.changed'),
    ));

    const reconnectedResponse = await app.request(`/api/v1/jobs/stream?workflowId=${workflowId}&metadata.queue=render&cursor=${encodeURIComponent(cursor)}`, {
      headers: { authorization: 'Bearer valid-project-token' },
    });
    const reconnectedBody = await readSseUntil(
      reconnectedResponse,
      (body) => body.includes('0c567f1d3d23'),
    );

    expect(reconnectedResponse.status).toBe(200);
    expect(reconnectedBody).toContain('0c567f1d3d23');
    expect(reconnectedBody).not.toContain('0c567f1d3d21');
    expect(reconnectedBody).not.toContain('0c567f1d3d22');
  });

  it('returns retention expiry when reconnecting a job stream from an expired cursor', async () => {
    const eventStore = new InMemoryRuntimeEventStoreProjection({
      now: () => new Date('2026-05-17T13:00:00.000Z'),
      retainForDays: 1,
    });
    const expired = await eventStore.project(jobEvent(1, { jobId, workflowId, metadata: { queue: 'render' } }, '2026-05-15T13:00:00.000Z'));
    await eventStore.project(jobEvent(2, { jobId: '01890f42-98c4-7cc3-aa5e-0c567f1d3d21', workflowId, metadata: { queue: 'render' } }, '2026-05-17T12:00:00.000Z'));
    const app = createApp({ apiAuthProvider: createFixedApiAuthProvider(authContext), runtimeEventStore: eventStore });

    const response = await app.request(`/api/v1/jobs/stream?metadata.queue=render&cursor=${encodeURIComponent(expired.cursor)}`, {
      headers: { authorization: 'Bearer valid-project-token' },
    });

    await expect(response.json()).resolves.toEqual({ error: 'retention_expired' });
    expect(response.status).toBe(410);
  });
});
