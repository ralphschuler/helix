import { describe, expect, it } from 'vitest';

import {
  createMockBrowserAuthProvider,
  defaultMockAuthContext,
  mockBrowserSessionHeader,
} from './features/auth/browser-auth.js';
import { InMemoryRuntimeEventStoreProjection } from './features/runtime/event-store.js';
import { createApp } from './server/app.js';

const adminSession = {
  ...defaultMockAuthContext,
  sessionId: 'admin-session',
  permissions: ['admin:read', 'project:read'],
};

const customerSession = {
  ...defaultMockAuthContext,
  sessionId: 'customer-session',
  permissions: ['project:read'],
};

function createTestApp(eventStore = new InMemoryRuntimeEventStoreProjection()) {
  return createApp({
    browserAuthProvider: createMockBrowserAuthProvider({
      sessions: {
        'admin-session': adminSession,
        'customer-session': customerSession,
      },
    }),
    runtimeEventStore: eventStore,
  });
}

function runtimeEvent(sequence: number, payload: Record<string, unknown>) {
  return {
    tenantId: adminSession.tenantId,
    projectId: adminSession.projectId,
    id: `01890f42-98c4-7cc3-aa5e-0c567f1d3d4${sequence}`,
    eventType: sequence === 1 ? 'job.state.changed' : 'workflow.step.failed',
    eventVersion: 1,
    orderingKey: `ops:${sequence}`,
    payload,
    occurredAt: new Date(`2026-05-15T13:00:0${sequence}.000Z`),
    recordedAt: new Date(`2026-05-15T13:00:1${sequence}.000Z`),
  };
}

describe('admin ops dashboard API', () => {
  it('returns a read-only tenant/project-scoped execution timeline without raw payloads or logs', async () => {
    const eventStore = new InMemoryRuntimeEventStoreProjection();
    await eventStore.project(runtimeEvent(1, {
      jobId: '01890f42-98c4-7cc3-aa5e-0c567f1d3d20',
      state: 'running',
      payload: { secret: 'top-secret-token' },
      log: 'raw worker log',
    }));
    await eventStore.project(runtimeEvent(2, {
      workflowId: '01890f42-98c4-7cc3-aa5e-0c567f1d3d10',
      runId: '01890f42-98c4-7cc3-aa5e-0c567f1d3d11',
      stepId: 'render',
      state: 'failed',
    }));

    const response = await createTestApp(eventStore).request('/admin/api/v1/ops-dashboard', {
      headers: { [mockBrowserSessionHeader]: 'admin-session' },
    });

    expect(response.status).toBe(200);
    const body = await response.json();

    expect(body).toMatchObject({
      audience: 'admin',
      tenantId: adminSession.tenantId,
      projectId: adminSession.projectId,
      mode: 'read_only',
      health: {
        totalEvents: 2,
        failingEvents: 1,
      },
    });
    expect(body.timeline).toEqual([
      expect.objectContaining({ type: 'workflow.step.failed', status: 'failed', sequence: 2 }),
      expect.objectContaining({ type: 'job.state.changed', status: 'running', sequence: 1 }),
    ]);
    expect(collectObjectKeys(body)).not.toEqual(expect.arrayContaining(['payload', 'payloads', 'log', 'logs']));
    expect(JSON.stringify(body)).not.toContain('top-secret-token');
    expect(JSON.stringify(body)).not.toContain('raw worker log');
  });

  it('requires admin read permission', async () => {
    const response = await createTestApp().request('/admin/api/v1/ops-dashboard', {
      headers: { [mockBrowserSessionHeader]: 'customer-session' },
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: 'missing_admin_read_permission',
    });
  });
});

function collectObjectKeys(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.flatMap(collectObjectKeys);
  }

  if (value !== null && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, child]) => [key, ...collectObjectKeys(child)]);
  }

  return [];
}
