import { describe, expect, it } from 'vitest';

import {
  HelixProducerClient,
  HelixRequestValidationError,
  HelixResponseValidationError,
  HelixSseError,
  type FetchLike,
} from './index.js';

const tenantId = '01890f42-98c4-7cc3-8a5e-0c567f1d3a01';
const projectId = '01890f42-98c4-7cc3-9a5e-0c567f1d3a02';
const jobId = '01890f42-98c4-7cc3-aa5e-0c567f1d3a03';
const workflowId = '01890f42-98c4-7cc3-ba5e-0c567f1d3a04';
const timestamp = '2026-05-15T12:00:00.000Z';

const job = {
  id: jobId,
  tenantId,
  projectId,
  state: 'queued',
  priority: 10,
  maxAttempts: 3,
  attemptCount: 0,
  readyAt: timestamp,
  idempotencyKey: 'job:1',
  constraints: {},
  metadata: { kind: 'thumbnail' },
  createdAt: timestamp,
  updatedAt: timestamp,
  finishedAt: null,
} as const;

describe('HelixProducerClient', () => {
  it('creates jobs with bearer auth and the required idempotency header', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    const fetch: FetchLike = async (input, init) => {
      capturedUrl = String(input);
      capturedInit = init;
      return Response.json({ job, ready: true }, { status: 201 });
    };
    const client = new HelixProducerClient({
      baseUrl: 'https://helix.example/self-hosted',
      apiKey: async () => 'project-secret',
      defaultHeaders: { 'x-client': 'test' },
      fetch,
    });

    const result = await client.jobs.create(
      { priority: 10, metadata: { kind: 'thumbnail' } },
      { idempotencyKey: 'job:1' },
    );

    expect(result).toEqual({ job, ready: true });
    expect(capturedUrl).toBe('https://helix.example/self-hosted/api/v1/jobs');
    const headers = new Headers(capturedInit?.headers);
    expect(headers.get('authorization')).toBe('Bearer project-secret');
    expect(headers.get('idempotency-key')).toBe('job:1');
    expect(headers.get('x-client')).toBe('test');
    expect(JSON.parse(String(capturedInit?.body))).toEqual({
      priority: 10,
      metadata: { kind: 'thumbnail' },
    });
  });

  it('exposes API failures and malformed successful responses as distinct errors', async () => {
    const forbidden = new HelixProducerClient({
      baseUrl: 'https://helix.example',
      apiKey: 'bad-key',
      fetch: async () => Response.json(
        { error: 'missing_permission', details: { permission: 'jobs:read' } },
        { status: 403 },
      ),
    });

    await expect(forbidden.jobs.list()).rejects.toMatchObject({
      name: 'HelixApiError',
      status: 403,
      code: 'missing_permission',
      details: { permission: 'jobs:read' },
    });

    const malformed = new HelixProducerClient({
      baseUrl: 'https://helix.example',
      apiKey: 'key',
      fetch: async () => Response.json({ jobs: [{ id: 'not-a-job' }] }),
    });
    await expect(malformed.jobs.list()).rejects.toBeInstanceOf(HelixResponseValidationError);
  });

  it('validates requests before dispatching them', async () => {
    let called = false;
    const client = new HelixProducerClient({
      baseUrl: 'https://helix.example',
      apiKey: 'key',
      fetch: async () => {
        called = true;
        return Response.json({ job, ready: true });
      },
    });

    await expect(client.jobs.create(
      { priority: -1 },
      { idempotencyKey: 'job:invalid' },
    )).rejects.toBeInstanceOf(HelixRequestValidationError);
    expect(called).toBe(false);
  });

  it('reads chunked SSE events and carries stream filters in the request URL', async () => {
    const encoder = new TextEncoder();
    let capturedUrl = '';
    let accept = '';
    const runtimeEvent = {
      id: '01890f42-98c4-7cc3-8a5e-0c567f1d3a05',
      type: 'job.created',
      version: 1,
      orderingKey: jobId,
      payload: { jobId },
      occurredAt: timestamp,
      recordedAt: timestamp,
    };
    const eventText = `id: cursor-2\nevent: job.created\ndata: ${JSON.stringify(runtimeEvent)}\n\n`;
    const fetch: FetchLike = async (input, init) => {
      capturedUrl = String(input);
      accept = new Headers(init?.headers).get('accept') ?? '';
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(eventText.slice(0, 19)));
          controller.enqueue(encoder.encode(eventText.slice(19)));
          controller.close();
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    };
    const client = new HelixProducerClient({
      baseUrl: 'https://helix.example',
      apiKey: 'key',
      fetch,
    });

    const events = [];
    for await (const event of client.jobs.stream({
      cursor: 'cursor-1',
      limit: 25,
      workflowId,
      metadata: { kind: 'thumbnail' },
    })) {
      events.push(event);
    }

    expect(events).toEqual([{ cursor: 'cursor-2', ...runtimeEvent }]);
    expect(accept).toBe('text/event-stream');
    const url = new URL(capturedUrl);
    expect(url.pathname).toBe('/api/v1/jobs/stream');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      cursor: 'cursor-1',
      limit: '25',
      workflowId,
      'metadata.kind': 'thumbnail',
    });
  });

  it('cancels the live response body when a stream consumer stops early', async () => {
    const encoder = new TextEncoder();
    let canceled = false;
    const runtimeEvent = {
      id: '01890f42-98c4-7cc3-8a5e-0c567f1d3a05',
      type: 'job.created',
      version: 1,
      orderingKey: jobId,
      payload: { jobId },
      occurredAt: timestamp,
      recordedAt: timestamp,
    };
    const eventText = `id: cursor-live\nevent: job.created\ndata: ${JSON.stringify(runtimeEvent)}\n\n`;
    const client = new HelixProducerClient({
      baseUrl: 'https://helix.example',
      apiKey: 'key',
      fetch: async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(eventText));
        },
        cancel() {
          canceled = true;
        },
      }), { headers: { 'content-type': 'text/event-stream' } }),
    });

    for await (const event of client.jobs.stream()) {
      expect(event.cursor).toBe('cursor-live');
      break;
    }

    expect(canceled).toBe(true);
  });

  it('surfaces a terminal server stream error with its stable code', async () => {
    const client = new HelixProducerClient({
      baseUrl: 'https://helix.example',
      apiKey: 'key',
      fetch: async () => new Response(
        'event: helix.error\ndata: {"error":"retention_expired"}\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      ),
    });

    await expect(client.jobs.stream().next()).rejects.toEqual(
      expect.objectContaining({
        name: HelixSseError.name,
        message: 'Helix event stream closed with retention_expired.',
      }),
    );
  });

  it('targets the existing workflow and schedule collection routes', async () => {
    const paths: string[] = [];
    const client = new HelixProducerClient({
      baseUrl: 'https://helix.example',
      apiKey: 'key',
      fetch: async (input) => {
        const url = new URL(String(input));
        paths.push(url.pathname);
        return url.pathname.endsWith('/workflows')
          ? Response.json({ workflows: [] })
          : Response.json({ schedules: [] });
      },
    });

    await expect(client.workflows.list()).resolves.toEqual({ workflows: [] });
    await expect(client.schedules.list()).resolves.toEqual({ schedules: [] });
    expect(paths).toEqual(['/api/v1/workflows', '/api/v1/schedules']);
  });
});
