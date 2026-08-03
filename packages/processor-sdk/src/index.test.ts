import { describe, expect, it, vi } from 'vitest';

import {
  createAgentTokenProvider,
  exchangeAgentRegistrationCredential,
  HelixRequestValidationError,
  HelixResponseValidationError,
  HelixProcessorClient,
  type FetchLike,
} from './index.js';

const tenantId = '01890f42-98c4-7cc3-8a5e-0c567f1d3a01';
const projectId = '01890f42-98c4-7cc3-9a5e-0c567f1d3a02';
const jobId = '01890f42-98c4-7cc3-aa5e-0c567f1d3a03';
const attemptId = '01890f42-98c4-7cc3-ba5e-0c567f1d3a04';
const leaseId = '01890f42-98c4-7cc3-8a5e-0c567f1d3a05';
const agentId = '01890f42-98c4-7cc3-9a5e-0c567f1d3a06';
const acquiredAt = '2026-05-15T12:00:00.000Z';
const expiresAt = '2026-05-15T12:05:00.000Z';

const claim = {
  job: {
    id: jobId,
    tenantId,
    projectId,
    state: 'running',
    priority: 0,
    maxAttempts: 3,
    attemptCount: 1,
    readyAt: acquiredAt,
    idempotencyKey: 'job:1',
    constraints: {},
    metadata: {},
    createdAt: acquiredAt,
    updatedAt: acquiredAt,
    finishedAt: null,
  },
  attempt: {
    id: attemptId,
    tenantId,
    projectId,
    jobId,
    attemptNumber: 1,
    state: 'running',
    agentId,
    startedAt: acquiredAt,
    finishedAt: null,
    failureCode: null,
    failureMessage: null,
  },
  lease: {
    id: leaseId,
    tenantId,
    projectId,
    jobId,
    attemptId,
    agentId,
    state: 'active',
    acquiredAt,
    expiresAt,
    lastHeartbeatAt: acquiredAt,
    releasedAt: null,
    expiredAt: null,
    canceledAt: null,
  },
} as const;

describe('HelixProcessorClient', () => {
  it('exchanges a registration credential without sending bearer authentication', async () => {
    let capturedHeaders = new Headers();
    let capturedBody: unknown;

    await expect(exchangeAgentRegistrationCredential({
      baseUrl: 'https://helix.example',
      registrationCredential: 'hag_prefix.registration-secret',
      defaultHeaders: { authorization: 'Bearer default-secret', 'x-default': 'present' },
      headers: { Authorization: 'Bearer request-secret', 'x-request': 'present' },
      fetch: async (_input, init) => {
        capturedHeaders = new Headers(init?.headers);
        capturedBody = JSON.parse(String(init?.body)) as unknown;
        return Response.json({
          tokenId: '01890f42-98c4-7cc3-aa5e-0c567f1d3a07',
          token: 'hat_prefix.short-lived-secret',
          expiresAt: '2026-08-03T08:15:00.000Z',
        });
      },
    })).resolves.toEqual({
      tokenId: '01890f42-98c4-7cc3-aa5e-0c567f1d3a07',
      token: 'hat_prefix.short-lived-secret',
      expiresAt: '2026-08-03T08:15:00.000Z',
    });
    expect(capturedHeaders.has('authorization')).toBe(false);
    expect(capturedHeaders.get('x-default')).toBe('present');
    expect(capturedHeaders.get('x-request')).toBe('present');
    expect(capturedBody).toEqual({
      registrationCredential: 'hag_prefix.registration-secret',
    });
  });

  it('maps invalid registration credentials to the SDK request-validation error', async () => {
    const request = exchangeAgentRegistrationCredential({
      baseUrl: 'https://helix.example',
      registrationCredential: '   ',
      fetch: vi.fn(),
    });

    await expect(request).rejects.toMatchObject({
      name: 'HelixRequestValidationError',
      operation: 'agents.exchangeRegistrationCredential',
    });
    await expect(request).rejects.toBeInstanceOf(HelixRequestValidationError);
  });

  it('redacts token material from malformed successful exchange responses', async () => {
    const secret = 'hat_prefix.short-lived-secret';
    let validationError: HelixResponseValidationError | undefined;

    try {
      await exchangeAgentRegistrationCredential({
        baseUrl: 'https://helix.example',
        registrationCredential: 'hag_prefix.registration-secret',
        fetch: async () => Response.json({
          tokenId: '01890f42-98c4-7cc3-aa5e-0c567f1d3a07',
          token: secret,
          expiresAt: 'not-a-timestamp',
          debug: { access_token: secret },
        }),
      });
    } catch (error) {
      if (error instanceof HelixResponseValidationError) {
        validationError = error;
      } else {
        throw error;
      }
    }

    expect(validationError).toBeDefined();
    expect(validationError?.operation).toBe('agents.exchangeRegistrationCredential');
    expect(validationError?.responseBody).toEqual({
      tokenId: '01890f42-98c4-7cc3-aa5e-0c567f1d3a07',
      token: '[REDACTED]',
      expiresAt: 'not-a-timestamp',
      debug: { access_token: '[REDACTED]' },
    });
    expect(JSON.stringify(validationError)).not.toContain(secret);
  });

  it('caches agent tokens, coalesces concurrent exchanges, and refreshes before expiry', async () => {
    vi.useFakeTimers();
    vi.setSystemTime('2026-08-03T08:00:00.000Z');

    try {
      let exchanges = 0;
      const provider = createAgentTokenProvider({
        baseUrl: 'https://helix.example',
        registrationCredential: 'hag_prefix.registration-secret',
        refreshBeforeExpiryMs: 60_000,
        fetch: async () => {
          exchanges += 1;
          return Response.json({
            tokenId: exchanges === 1
              ? '01890f42-98c4-7cc3-aa5e-0c567f1d3a07'
              : '01890f42-98c4-7cc3-aa5e-0c567f1d3a08',
            token: `hat_prefix.token-${exchanges}`,
            expiresAt: exchanges === 1
              ? '2026-08-03T08:10:00.000Z'
              : '2026-08-03T08:20:00.000Z',
          });
        },
      });

      await expect(Promise.all([provider(), provider()])).resolves.toEqual([
        'hat_prefix.token-1',
        'hat_prefix.token-1',
      ]);
      await expect(provider()).resolves.toBe('hat_prefix.token-1');
      expect(exchanges).toBe(1);

      vi.setSystemTime('2026-08-03T08:09:30.000Z');
      await expect(Promise.all([provider(), provider()])).resolves.toEqual([
        'hat_prefix.token-2',
        'hat_prefix.token-2',
      ]);
      expect(exchanges).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses a still-valid cached token when an early refresh transiently fails', async () => {
    vi.useFakeTimers();
    vi.setSystemTime('2026-08-03T08:00:00.000Z');

    try {
      let exchanges = 0;
      const provider = createAgentTokenProvider({
        baseUrl: 'https://helix.example',
        registrationCredential: 'hag_prefix.registration-secret',
        refreshBeforeExpiryMs: 60_000,
        fetch: async () => {
          exchanges += 1;

          if (exchanges > 1) {
            return Response.json({ error: 'temporarily_unavailable' }, { status: 503 });
          }

          return Response.json({
            tokenId: '01890f42-98c4-7cc3-aa5e-0c567f1d3a07',
            token: 'hat_prefix.cached-token',
            expiresAt: '2026-08-03T08:02:00.000Z',
          });
        },
      });

      await expect(provider()).resolves.toBe('hat_prefix.cached-token');
      vi.setSystemTime('2026-08-03T08:01:30.000Z');
      await expect(provider()).resolves.toBe('hat_prefix.cached-token');
      expect(exchanges).toBe(2);

      vi.setSystemTime('2026-08-03T08:02:01.000Z');
      await expect(provider()).rejects.toMatchObject({
        name: 'HelixApiError',
        code: 'temporarily_unavailable',
      });
      expect(exchanges).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses the agent token to claim work', async () => {
    let capturedUrl = '';
    let capturedHeaders = new Headers();
    const client = new HelixProcessorClient({
      baseUrl: 'https://helix.example/runtime',
      agentToken: async () => 'agent-secret',
      fetch: async (input, init) => {
        capturedUrl = String(input);
        capturedHeaders = new Headers(init?.headers);
        return Response.json({ claim, rejection: null });
      },
    });

    await expect(client.claim({ leaseTtlSeconds: 300 })).resolves.toEqual({
      claim,
      rejection: null,
    });
    expect(capturedUrl).toBe('https://helix.example/runtime/api/v1/jobs/claim');
    expect(capturedHeaders.get('authorization')).toBe('Bearer agent-secret');
  });

  it('maps heartbeat, progress, complete, and fail to the v1 attempt routes', async () => {
    const calls: { readonly path: string; readonly body: unknown }[] = [];
    const fetch: FetchLike = async (input, init) => {
      const path = new URL(String(input)).pathname;
      calls.push({ path, body: JSON.parse(String(init?.body)) as unknown });

      if (path.endsWith('/heartbeat')) {
        return Response.json({ lease: claim.lease });
      }
      if (path.endsWith('/progress')) {
        return Response.json({ accepted: true }, { status: 202 });
      }
      if (path.endsWith('/fail')) {
        return Response.json({ transition: claim, duplicate: false });
      }
      return Response.json({ transition: claim, duplicate: false });
    };
    const client = new HelixProcessorClient({
      baseUrl: 'https://helix.example',
      agentToken: 'agent-secret',
      fetch,
    });

    await client.heartbeat(claim, { leaseTtlSeconds: 120 });
    await client.progress(claim, { percent: 50, message: 'Halfway' });
    await client.complete(claim);
    await client.fail(claim, { failureCode: 'render_failed', failureMessage: 'GPU error' });

    expect(calls).toEqual([
      {
        path: `/api/v1/jobs/${jobId}/leases/${leaseId}/heartbeat`,
        body: { leaseTtlSeconds: 120 },
      },
      {
        path: `/api/v1/jobs/${jobId}/attempts/${attemptId}/leases/${leaseId}/progress`,
        body: { percent: 50, message: 'Halfway' },
      },
      {
        path: `/api/v1/jobs/${jobId}/attempts/${attemptId}/leases/${leaseId}/complete`,
        body: {},
      },
      {
        path: `/api/v1/jobs/${jobId}/attempts/${attemptId}/leases/${leaseId}/fail`,
        body: { failureCode: 'render_failed', failureMessage: 'GPU error' },
      },
    ]);
  });

  it('polls, reports progress, and completes successful handler work', async () => {
    const paths: string[] = [];
    const fetch: FetchLike = async (input) => {
      const path = new URL(String(input)).pathname;
      paths.push(path);

      if (path.endsWith('/claim')) {
        return Response.json({ claim, rejection: null });
      }
      if (path.endsWith('/progress')) {
        return Response.json({ accepted: true }, { status: 202 });
      }
      return Response.json({ transition: claim, duplicate: false });
    };
    const client = new HelixProcessorClient({
      baseUrl: 'https://helix.example',
      agentToken: 'agent-secret',
      fetch,
    });

    const result = await client.poll(
      async (_claimed, context) => {
        await context.progress({ percent: 100 });
      },
      { maxJobs: 1 },
    );

    expect(result).toEqual({ claimed: 1, completed: 1, failed: 0 });
    expect(paths).toEqual([
      '/api/v1/jobs/claim',
      `/api/v1/jobs/${jobId}/attempts/${attemptId}/leases/${leaseId}/progress`,
      `/api/v1/jobs/${jobId}/attempts/${attemptId}/leases/${leaseId}/complete`,
    ]);
  });

  it('turns handler failures into failed attempts and can keep polling', async () => {
    const bodies: unknown[] = [];
    const client = new HelixProcessorClient({
      baseUrl: 'https://helix.example',
      agentToken: 'agent-secret',
      fetch: async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith('/claim')) {
          return Response.json({ claim, rejection: null });
        }
        bodies.push(JSON.parse(String(init?.body)) as unknown);
        return Response.json({ transition: claim, duplicate: false });
      },
    });

    const result = await client.poll(
      () => {
        throw new Error('model crashed');
      },
      { maxJobs: 1, failureCode: 'worker_failed' },
    );

    expect(result).toEqual({ claimed: 1, completed: 0, failed: 1 });
    expect(bodies).toEqual([{ failureCode: 'worker_failed', failureMessage: 'model crashed' }]);
  });

  it('does not convert an uncertain completion request into a failed attempt', async () => {
    const paths: string[] = [];
    const client = new HelixProcessorClient({
      baseUrl: 'https://helix.example',
      agentToken: 'agent-secret',
      fetch: async (input) => {
        const path = new URL(String(input)).pathname;
        paths.push(path);
        return path.endsWith('/claim')
          ? Response.json({ claim, rejection: null })
          : Response.json({ error: 'temporarily_unavailable' }, { status: 503 });
      },
    });

    await expect(client.poll(() => undefined, { maxJobs: 1 })).rejects.toMatchObject({
      code: 'temporarily_unavailable',
      status: 503,
    });
    expect(paths).toEqual([
      '/api/v1/jobs/claim',
      `/api/v1/jobs/${jobId}/attempts/${attemptId}/leases/${leaseId}/complete`,
    ]);
  });

  it('stops an idle poll loop through AbortSignal', async () => {
    const abort = new AbortController();
    let requests = 0;
    const client = new HelixProcessorClient({
      baseUrl: 'https://helix.example',
      agentToken: 'agent-secret',
      fetch: async () => {
        requests += 1;
        abort.abort();
        return Response.json({ claim: null });
      },
    });

    await expect(client.poll(() => undefined, {
      signal: abort.signal,
      idleDelayMs: 60_000,
    })).resolves.toEqual({ claimed: 0, completed: 0, failed: 0 });
    expect(requests).toBe(1);
  });

  it('preserves structured API errors', async () => {
    const client = new HelixProcessorClient({
      baseUrl: 'https://helix.example',
      agentToken: 'expired',
      fetch: async () => Response.json({ error: 'unauthenticated_api_request' }, { status: 401 }),
    });

    await expect(client.claim()).rejects.toMatchObject({
      name: 'HelixApiError',
      status: 401,
      code: 'unauthenticated_api_request',
    });
  });
});
