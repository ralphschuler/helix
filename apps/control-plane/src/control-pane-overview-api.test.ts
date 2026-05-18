import { describe, expect, it } from 'vitest';

import {
  createMockBrowserAuthProvider,
  defaultMockAuthContext,
  mockBrowserSessionHeader,
} from './features/auth/browser-auth.js';
import { createApp } from './server/app.js';

const customerSession = {
  ...defaultMockAuthContext,
  sessionId: 'customer-session',
  permissions: ['project:read', 'billing:read'],
};

const adminSession = {
  ...defaultMockAuthContext,
  sessionId: 'admin-session',
  permissions: ['admin:read', 'project:read', 'billing:read'],
};

const projectReadlessSession = {
  ...defaultMockAuthContext,
  sessionId: 'project-readless-session',
  permissions: ['billing:read'],
};

function createTestApp() {
  return createApp({
    browserAuthProvider: createMockBrowserAuthProvider({
      sessions: {
        'customer-session': customerSession,
        'admin-session': adminSession,
        'project-readless-session': projectReadlessSession,
      },
    }),
  });
}

describe('control pane overview browser APIs', () => {
  it('returns a tenant/project-scoped customer overview without raw payload or log fields', async () => {
    const response = await createTestApp().request('/browser/api/v1/control-pane/overview', {
      headers: {
        [mockBrowserSessionHeader]: 'customer-session',
      },
    });

    expect(response.status).toBe(200);
    const body = await response.json();

    expect(body).toMatchObject({
      audience: 'customer',
      tenantId: customerSession.tenantId,
      projectId: customerSession.projectId,
    });
    expect(body.sections.map((section: { id: string }) => section.id)).toContain('customer-overview');
    expect(body.sections.map((section: { id: string }) => section.id)).not.toContain('tenants');
    expect(body.sections.every((section: { audience: string }) => ['customer', 'both'].includes(section.audience))).toBe(true);
    const actions = body.sections.flatMap((section: { actions: Array<{ audience: string; id: string; enabled: boolean; gateReason?: string; missingPermissions?: string[] }> }) => section.actions);
    expect(actions.every((action: { audience: string }) => ['customer', 'both'].includes(action.audience))).toBe(true);
    expect(actions.find((action: { id: string }) => action.id === 'create-job')).toMatchObject({
      enabled: false,
      gateReason: 'missing_permission',
      missingPermissions: ['project:write'],
    });
    expect(collectObjectKeys(body)).not.toEqual(expect.arrayContaining(['payload', 'payloads', 'log', 'logs']));
  });

  it('requires project read permission for the customer overview API', async () => {
    const response = await createTestApp().request('/browser/api/v1/control-pane/overview', {
      headers: {
        [mockBrowserSessionHeader]: 'project-readless-session',
      },
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: 'missing_project_read_permission',
    });
  });

  it('requires admin read permission for the admin overview API', async () => {
    const response = await createTestApp().request('/admin/api/v1/control-pane/overview', {
      headers: {
        [mockBrowserSessionHeader]: 'customer-session',
      },
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: 'missing_admin_read_permission',
    });
  });

  it('returns admin sections and disabled blocker reasons for the admin overview API', async () => {
    const response = await createTestApp().request('/admin/api/v1/control-pane/overview', {
      headers: {
        [mockBrowserSessionHeader]: 'admin-session',
      },
    });

    expect(response.status).toBe(200);
    const body = await response.json();

    expect(body).toMatchObject({
      audience: 'admin',
      tenantId: adminSession.tenantId,
    });
    expect(body.sections.map((section: { id: string }) => section.id)).toContain('replay-dlq');
    expect(body.sections.map((section: { id: string }) => section.id)).not.toContain('customer-overview');
    expect(body.sections.every((section: { audience: string }) => section.audience === 'admin')).toBe(true);
    expect(body.sections.some((section: { actions: Array<{ enabled: boolean; blockerReason?: string }> }) =>
      section.actions.some((action) => action.enabled === false && typeof action.blockerReason === 'string'),
    )).toBe(true);
    expect(collectObjectKeys(body)).not.toEqual(expect.arrayContaining(['payload', 'payloads', 'log', 'logs']));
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
