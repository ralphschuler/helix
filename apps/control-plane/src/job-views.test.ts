import { describe, expect, it } from 'vitest';

import {
  createMockBrowserAuthProvider,
  defaultMockAuthContext,
  mockBrowserSessionHeader,
} from './features/auth/browser-auth.js';
import { InMemoryJobRepository, JobService } from './features/jobs/job-service.js';
import { createApp } from './server/app.js';

const tenantId = defaultMockAuthContext.tenantId;
const projectId = defaultMockAuthContext.projectId;
const jobId = '01890f42-98c4-7cc3-aa5e-0c567f1d3b01';
const attemptId = '01890f42-98c4-7cc3-aa5e-0c567f1d3b02';
const leaseId = '01890f42-98c4-7cc3-aa5e-0c567f1d3b03';
const agentId = '01890f42-98c4-7cc3-aa5e-0c567f1d3b04';

function createSeededJobViewsApp() {
  const repository = new InMemoryJobRepository();

  repository.jobs.push({
    tenantId,
    projectId,
    id: jobId,
    state: 'dead_lettered',
    priority: 3,
    maxAttempts: 1,
    attemptCount: 1,
    readyAt: '2026-05-15T13:00:00.000Z',
    idempotencyKey: 'raw-client-key',
    constraints: {
      capability: 'thumbnail',
      rawPayloadPointer: 's3://private/input.json',
    },
    metadata: { rawPayload: 'secret-image-bytes', source: 'sdk' },
    createdAt: '2026-05-15T13:00:00.000Z',
    updatedAt: '2026-05-15T13:05:00.000Z',
    finishedAt: '2026-05-15T13:05:00.000Z',
  });
  repository.attempts.push({
    tenantId,
    projectId,
    id: attemptId,
    jobId,
    attemptNumber: 1,
    state: 'failed',
    agentId,
    startedAt: '2026-05-15T13:01:00.000Z',
    finishedAt: '2026-05-15T13:05:00.000Z',
    failureCode: 'processor_error',
    failureMessage: 'private stack trace with customer payload',
  });
  repository.leases.push({
    tenantId,
    projectId,
    id: leaseId,
    jobId,
    attemptId,
    agentId,
    state: 'released',
    acquiredAt: '2026-05-15T13:01:00.000Z',
    expiresAt: '2026-05-15T13:06:00.000Z',
    lastHeartbeatAt: '2026-05-15T13:03:00.000Z',
    releasedAt: '2026-05-15T13:05:00.000Z',
    expiredAt: null,
    canceledAt: null,
  });

  return createApp({
    browserAuthProvider: createMockBrowserAuthProvider({
      sessions: {
        admin: {
          ...defaultMockAuthContext,
          sessionId: 'admin',
          permissions: ['admin:read', 'jobs:read'],
        },
      },
    }),
    jobService: new JobService({ repository }),
  });
}

describe('admin job views', () => {
  it('exposes read-only job, DLQ, attempt, and lease history without raw data', async () => {
    const response = await createSeededJobViewsApp().request(
      '/admin/api/v1/job-views',
      { headers: { [mockBrowserSessionHeader]: 'admin' } },
    );

    expect(response.status).toBe(200);
    const body = await response.json();

    expect(body).toMatchObject({
      audience: 'admin',
      tenantId,
      projectId,
      mode: 'read_only',
      rawDataPolicy: 'Raw payloads and logs are hidden by default.',
      jobs: [
        {
          id: jobId,
          state: 'dead_lettered',
          attemptCount: 1,
          maxAttempts: 1,
          latestFailureCode: 'processor_error',
          latestFailureMessage: null,
        },
      ],
      dlq: [
        {
          id: jobId,
          state: 'dead_lettered',
          latestFailureCode: 'processor_error',
        },
      ],
      details: [
        {
          jobId,
          attempts: [
            {
              id: attemptId,
              state: 'failed',
              failureCode: 'processor_error',
              failureMessage: null,
            },
          ],
          leases: [{ id: leaseId, attemptId, state: 'released', agentId }],
        },
      ],
      mutations: [],
    });

    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('secret-image-bytes');
    expect(serialized).not.toContain('s3://private/input.json');
    expect(serialized).not.toContain('private stack trace');
    expect(serialized).not.toContain('raw-client-key');
  });

  it('denies users without jobs:read and unauthenticated sessions', async () => {
    const app = createApp({
      browserAuthProvider: createMockBrowserAuthProvider({
        sessions: {
          admin: {
            ...defaultMockAuthContext,
            sessionId: 'admin',
            permissions: ['admin:read'],
          },
        },
      }),
      jobService: new JobService({ repository: new InMemoryJobRepository() }),
    });

    const unauthenticated = await app.request('/admin/api/v1/job-views', {
      headers: { [mockBrowserSessionHeader]: 'missing' },
    });
    const unauthorized = await app.request('/admin/api/v1/job-views', {
      headers: { [mockBrowserSessionHeader]: 'admin' },
    });

    expect(unauthenticated.status).toBe(401);
    expect(unauthorized.status).toBe(403);
  });
});
