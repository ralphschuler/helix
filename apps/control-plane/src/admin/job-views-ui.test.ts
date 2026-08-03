import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import {
  AdminDlqViewsContent,
  AdminJobViewsContent,
  type AdminJobViewsLoadState,
} from './router.js';
import {
  AdminJobViewsRequestError,
  adminJobViewsQueryOptions,
  fetchAdminJobViews,
  type AdminJobViewsResponse,
} from './queries.js';

const projectId = '01890f42-98c4-7cc3-9a5e-0c567f1d3a78';
const queuedJobId = '01890f42-98c4-7cc3-aa5e-0c567f1d3b00';
const deadLetteredJobId = '01890f42-98c4-7cc3-aa5e-0c567f1d3b01';
const attemptId = '01890f42-98c4-7cc3-aa5e-0c567f1d3b02';
const leaseId = '01890f42-98c4-7cc3-aa5e-0c567f1d3b03';
const agentId = '01890f42-98c4-7cc3-aa5e-0c567f1d3b04';

const jobViewsResponse: AdminJobViewsResponse = {
  audience: 'admin',
  tenantId: '01890f42-98c4-7cc3-8a5e-0c567f1d3a77',
  projectId,
  mode: 'read_only',
  jobs: [
    {
      id: queuedJobId,
      state: 'queued',
      priority: 1,
      maxAttempts: 3,
      attemptCount: 0,
      readyAt: '2026-05-15T12:00:00.000Z',
      createdAt: '2026-05-15T12:00:00.000Z',
      updatedAt: '2026-05-15T12:00:00.000Z',
      finishedAt: null,
      latestFailureCode: null,
      latestFailureMessage: null,
    },
    {
      id: deadLetteredJobId,
      state: 'dead_lettered',
      priority: 3,
      maxAttempts: 1,
      attemptCount: 1,
      readyAt: '2026-05-15T13:00:00.000Z',
      createdAt: '2026-05-15T13:00:00.000Z',
      updatedAt: '2026-05-15T13:05:00.000Z',
      finishedAt: '2026-05-15T13:05:00.000Z',
      latestFailureCode: 'processor_error',
      latestFailureMessage: null,
    },
  ],
  dlq: [
    {
      id: deadLetteredJobId,
      state: 'dead_lettered',
      priority: 3,
      maxAttempts: 1,
      attemptCount: 1,
      readyAt: '2026-05-15T13:00:00.000Z',
      createdAt: '2026-05-15T13:00:00.000Z',
      updatedAt: '2026-05-15T13:05:00.000Z',
      finishedAt: '2026-05-15T13:05:00.000Z',
      latestFailureCode: 'processor_error',
      latestFailureMessage: null,
    },
  ],
  details: [
    {
      jobId: deadLetteredJobId,
      attempts: [
        {
          id: attemptId,
          jobId: deadLetteredJobId,
          attemptNumber: 1,
          state: 'failed',
          agentId,
          startedAt: '2026-05-15T13:01:00.000Z',
          finishedAt: '2026-05-15T13:05:00.000Z',
          failureCode: 'processor_error',
          failureMessage: null,
        },
      ],
      leases: [
        {
          id: leaseId,
          jobId: deadLetteredJobId,
          attemptId,
          agentId,
          state: 'released',
          acquiredAt: '2026-05-15T13:01:00.000Z',
          expiresAt: '2026-05-15T13:06:00.000Z',
          lastHeartbeatAt: '2026-05-15T13:03:00.000Z',
          releasedAt: '2026-05-15T13:05:00.000Z',
          expiredAt: null,
          canceledAt: null,
        },
      ],
    },
  ],
  mutations: [],
  rawDataPolicy: 'Raw payloads and logs are hidden by default.',
};

describe('admin job views query', () => {
  it('fetches the read-only job view with same-origin credentials', async () => {
    const fetcher: typeof fetch = vi.fn(async () =>
      Response.json(jobViewsResponse),
    );

    await expect(fetchAdminJobViews(fetcher)).resolves.toEqual(jobViewsResponse);
    expect(fetcher).toHaveBeenCalledWith('/admin/api/v1/job-views', {
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
    });
    expect(adminJobViewsQueryOptions.queryKey).toEqual(['admin', 'job-views']);
    expect(adminJobViewsQueryOptions.staleTime).toBe(15_000);
  });

  it('turns non-success responses into status-only request errors', async () => {
    const fetcher: typeof fetch = vi.fn(async () =>
      Response.json({ error: 'private backend detail' }, { status: 503 }),
    );

    await expect(fetchAdminJobViews(fetcher)).rejects.toEqual(
      new AdminJobViewsRequestError(503),
    );
  });
});

describe('admin job and DLQ rendering', () => {
  it('renders job status, attempts, leases, and only dead-lettered jobs in the DLQ', () => {
    const readyState: AdminJobViewsLoadState = {
      status: 'ready',
      data: jobViewsResponse,
    };
    const jobsHtml = renderJobViews(readyState);
    const dlqHtml = renderDlqViews(readyState);

    expect(jobsHtml).toContain(queuedJobId);
    expect(jobsHtml).toContain(deadLetteredJobId);
    expect(jobsHtml).toContain('dead lettered');
    expect(jobsHtml).toContain('Attempts');
    expect(jobsHtml).toContain(attemptId);
    expect(jobsHtml).toContain('processor_error');
    expect(jobsHtml).toContain('Leases');
    expect(jobsHtml).toContain(leaseId);
    expect(jobsHtml).toContain(agentId);
    expect(dlqHtml).toContain(deadLetteredJobId);
    expect(dlqHtml).not.toContain(queuedJobId);
  });

  it('never renders raw data or failure messages even if an unsafe response adds them', () => {
    const unsafeResponse = {
      ...jobViewsResponse,
      rawPayload: 'secret-image-bytes',
      jobs: jobViewsResponse.jobs.map((job) => ({
        ...job,
        constraints: { pointer: 's3://private/input.json' },
        idempotencyKey: 'raw-client-key',
        latestFailureMessage: 'private stack trace from job summary',
      })),
      dlq: jobViewsResponse.dlq.map((job) => ({
        ...job,
        metadata: { rawPayload: 'secret-image-bytes' },
        latestFailureMessage: 'private stack trace from DLQ summary',
      })),
      details: jobViewsResponse.details.map((detail) => ({
        ...detail,
        attempts: detail.attempts.map((attempt) => ({
          ...attempt,
          failureMessage: 'private stack trace with customer payload',
        })),
      })),
    } as unknown as AdminJobViewsResponse;
    const readyState: AdminJobViewsLoadState = { status: 'ready', data: unsafeResponse };
    const html = `${renderJobViews(readyState)}${renderDlqViews(readyState)}`;

    expect(html).not.toContain('secret-image-bytes');
    expect(html).not.toContain('s3://private/input.json');
    expect(html).not.toContain('raw-client-key');
    expect(html).not.toContain('private stack trace');
    expect(html).not.toContain('customer payload');
  });

  it('renders distinct loading, failure, and empty states', () => {
    const emptyResponse: AdminJobViewsResponse = {
      ...jobViewsResponse,
      jobs: [],
      dlq: [],
      details: [],
    };

    expect(renderJobViews({ status: 'loading' })).toContain(
      'Loading job status and history',
    );
    expect(renderDlqViews({ status: 'loading' })).toContain('Loading DLQ entries');
    expect(renderJobViews({ status: 'error' })).toContain(
      'Job status and history could not be loaded',
    );
    expect(renderDlqViews({ status: 'error' })).toContain(
      'DLQ entries could not be loaded',
    );
    expect(renderJobViews({ status: 'ready', data: emptyResponse })).toContain(
      'No jobs are available for this project',
    );
    expect(renderDlqViews({ status: 'ready', data: emptyResponse })).toContain(
      'No dead-lettered jobs are available for this project',
    );
  });
});

function renderJobViews(state: AdminJobViewsLoadState): string {
  return renderToStaticMarkup(createElement(AdminJobViewsContent, { state }));
}

function renderDlqViews(state: AdminJobViewsLoadState): string {
  return renderToStaticMarkup(createElement(AdminDlqViewsContent, { state }));
}
