import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';

import { createMockBrowserAuthProvider, defaultMockAuthContext, mockBrowserSessionHeader } from './features/auth/browser-auth.js';
import { createApp } from './server/app.js';

const requiredAdminSections = [
  { path: '/admin', label: 'Overview', heading: 'Helix Admin' },
  { path: '/admin/tenants', label: 'Tenants', heading: 'Tenants' },
  { path: '/admin/projects', label: 'Projects', heading: 'Projects' },
  { path: '/admin/users-rbac', label: 'Users/RBAC', heading: 'Users/RBAC' },
  { path: '/admin/billing', label: 'Billing', heading: 'Billing' },
  { path: '/admin/processors', label: 'Processors', heading: 'Processors' },
  { path: '/admin/jobs', label: 'Jobs', heading: 'Jobs' },
  { path: '/admin/workflows', label: 'Workflows', heading: 'Workflows' },
  { path: '/admin/schedules', label: 'Schedules', heading: 'Schedules' },
  { path: '/admin/streams', label: 'Streams', heading: 'Streams' },
  { path: '/admin/replay-dlq', label: 'Replay/DLQ', heading: 'Replay/DLQ' },
  { path: '/admin/audit', label: 'Audit', heading: 'Audit' },
  { path: '/admin/settings', label: 'Settings', heading: 'Settings' },
  { path: '/admin/storage', label: 'Storage', heading: 'Storage' },
  { path: '/admin/quotas', label: 'Quotas', heading: 'Quotas' },
  { path: '/admin/health', label: 'Health', heading: 'Health' },
] as const;

const requiredCustomerSections = [
  { path: '/jobs', heading: 'Jobs' },
  { path: '/workflows', heading: 'Workflows' },
  { path: '/processors', heading: 'Processors' },
  { path: '/schedules', heading: 'Schedules' },
  { path: '/streams', heading: 'Streams' },
  { path: '/api-keys', heading: 'API Keys' },
  { path: '/billing', heading: 'Billing' },
  { path: '/settings', heading: 'Project Settings' },
] as const;

const dangerousControlLabels = [
  'Replay workflow from checkpoint',
  'Mutate DLQ entry',
  'Steer processor assignment',
  'Override tenant quota',
  'Rotate storage credentials',
  'Override billing entitlement',
] as const;

describe('customer workspace SSR route', () => {
  it('streams the authenticated customer workspace at the root route', async () => {
    const response = await createApp({
      browserAuthProvider: createMockBrowserAuthProvider({
        sessions: {
          customer: {
            ...defaultMockAuthContext,
            sessionId: 'customer',
            permissions: ['project:read', 'jobs:read', 'workflows:read'],
          },
        },
      }),
    }).request('/', {
      headers: {
        [mockBrowserSessionHeader]: 'customer',
      },
    });
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    const documentNonce = response.headers
      .get('content-security-policy')
      ?.match(/'nonce-([^']+)'/u)?.[1];
    expect(documentNonce).toBeTruthy();
    expect(html).toContain(`nonce="${documentNonce ?? ''}"`);
    expect(html).toContain('Helix Control Plane');
    expect(html).toContain('Customer workspace ready');
    expect(html).toContain(defaultMockAuthContext.tenantId);
    expect(html).toContain(defaultMockAuthContext.projectId);
    for (const label of ['Jobs', 'Workflows', 'Processors', 'Schedules', 'Streams', 'API Keys', 'Billing', 'Project Settings']) {
      expect(html).toContain(label);
    }
    expect(html).toContain('Create, inspect, and revoke scoped project API keys.');
    expect(html).toContain('Admin/operator controls remain behind /admin.');
    expect(html).toContain('Sign out');
    for (const adminOnlyLabel of ['Tenants', 'Replay/DLQ', 'Quotas', 'Storage', 'Health']) {
      expect(html).not.toContain(adminOnlyLabel);
    }
  });

  it.each(requiredCustomerSections)(
    'renders the $heading customer page as a real read-only or gated route',
    async (section) => {
      const response = await createApp().request(section.path, {
        headers: {
          [mockBrowserSessionHeader]: 'dev-session',
        },
      });
      const html = await response.text();
      const dom = new JSDOM(html, { url: `http://localhost${section.path}` });

      try {
        const document = dom.window.document;

        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toContain('text/html');
        expect(
          document.querySelector('[data-testid="customer-page-heading"]')?.textContent,
        ).toBe(section.heading);
        expect(document.querySelector('[data-testid="customer-section-page"]')).not.toBeNull();
        expect(document.body.textContent).toContain(
          section.path === '/billing' || section.path === '/settings'
            ? 'This feature is gated.'
            : section.path === '/api-keys' || section.path === '/processors'
              ? 'Credential management is ready.'
              : 'Read-only view ready.',
        );

        if (section.path === '/api-keys') {
          expect(document.querySelector('#project-api-key-manager')?.textContent).toBe(
            'Project API keys',
          );
          expect(document.querySelector('form input[name="name"]')).not.toBeNull();
          expect(document.body.textContent).toContain('Create API key');
        }

        if (section.path === '/processors') {
          expect(document.querySelector('#processor-agent-manager')?.textContent).toBe(
            'Processor agents',
          );
          expect(document.body.textContent).toContain('Register agent');
        }
      } finally {
        dom.window.close();
      }
    },
  );

  it('keeps non-admin customer users out of the admin interface', async () => {
    const app = createApp({
      browserAuthProvider: createMockBrowserAuthProvider({
        sessions: {
          customer: {
            ...defaultMockAuthContext,
            sessionId: 'customer',
            permissions: ['project:read', 'jobs:read', 'workflows:read'],
          },
        },
      }),
    });

    const rootResponse = await app.request('/', {
      headers: { [mockBrowserSessionHeader]: 'customer' },
    });
    const adminResponse = await app.request('/admin', {
      headers: { [mockBrowserSessionHeader]: 'customer' },
    });

    expect(rootResponse.status).toBe(200);
    expect(adminResponse.status).toBe(403);
    await expect(adminResponse.json()).resolves.toMatchObject({ error: 'missing_admin_read_permission' });
  });
});

describe('admin SSR route', () => {
  it('streams an admin HTML shell with dehydrated route data', async () => {
    const response = await createApp().request('/admin', {
      headers: {
        [mockBrowserSessionHeader]: 'dev-session',
      },
    });
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(html).toContain('<!doctype html>');
    expect(html).toContain('<div id="root">');
    expect(html).toContain('Helix Admin');
    expect(html).toContain('Protected-ready admin route');
    expect(html).toContain('__HELIX_DEHYDRATED_STATE__');
    expect(html).toContain('/src/entry-client.tsx');
    expect(html).toContain('Sign out');
  });

  it('renders the full admin navigation map with safe disabled steering controls', async () => {
    const response = await createApp().request('/admin', {
      headers: {
        [mockBrowserSessionHeader]: 'dev-session',
      },
    });
    const html = await response.text();
    const dom = new JSDOM(html, { url: 'http://localhost/admin' });

    try {
      const document = dom.window.document;

      for (const section of requiredAdminSections) {
        expect(document.querySelector(`a[href="${section.path}"]`)?.textContent).toContain(
          section.label,
        );
      }

      const disabledControlButtons = [
        ...document.querySelectorAll('button[data-testid="admin-disabled-control"]'),
      ];

      expect(disabledControlButtons).toHaveLength(dangerousControlLabels.length);
      for (const label of dangerousControlLabels) {
        const button = disabledControlButtons.find((candidate) =>
          candidate.textContent?.includes(label),
        );

        expect(button).toBeDefined();
        expect(button?.hasAttribute('disabled')).toBe(true);
      }
      expect(document.body.textContent).toContain('Disabled until replay compatibility and side-effect policies are enforced.');
      expect(document.body.textContent).toContain('Disabled until storage credential rotation is backed by isolation, confirmation, and audit flows.');
      expect(document.body.textContent).toContain('Disabled until billing entitlement override policy and audit requirements are implemented.');
      expect(document.body.textContent).toContain('Raw payloads and logs are hidden by default.');
    } finally {
      dom.window.close();
    }
  });

  it.each(requiredAdminSections)(
    'serves the $label admin section for an authorized mock user',
    async (section) => {
      const response = await createApp().request(section.path, {
        headers: {
          [mockBrowserSessionHeader]: 'dev-session',
        },
      });
      const html = await response.text();
      const dom = new JSDOM(html, { url: `http://localhost${section.path}` });

      try {
        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toContain('text/html');
        expect(
          dom.window.document.querySelector('[data-testid="admin-page-heading"]')?.textContent,
        ).toBe(section.heading);
      } finally {
        dom.window.close();
      }
    },
  );

  it('renders read-only job and DLQ view copy on the admin jobs routes', async () => {
    const jobsResponse = await createApp().request('/admin/jobs', {
      headers: { [mockBrowserSessionHeader]: 'dev-session' },
    });
    const dlqResponse = await createApp().request('/admin/replay-dlq', {
      headers: { [mockBrowserSessionHeader]: 'dev-session' },
    });
    const jobsHtml = await jobsResponse.text();
    const dlqHtml = await dlqResponse.text();

    expect(jobsResponse.status).toBe(200);
    expect(jobsHtml).toContain('Read-only job views');
    expect(jobsHtml).toContain('Job status, attempt history, and lease history are loaded in read-only mode.');
    expect(jobsHtml).toContain('Raw payloads, logs, and failure messages stay hidden.');
    expect(jobsHtml).toContain('Loading job status and history');
    expect(dlqResponse.status).toBe(200);
    expect(dlqHtml).toContain('Read-only DLQ entries');
    expect(dlqHtml).toContain('Loading DLQ entries');
    expect(dlqHtml).toContain('DLQ mutation and redrive controls remain disabled.');
  });

  it('renders local user and custom role controls on the Users/RBAC admin route', async () => {
    const response = await createApp().request('/admin/users-rbac', {
      headers: {
        [mockBrowserSessionHeader]: 'dev-session',
      },
    });
    const html = await response.text();
    const dom = new JSDOM(html, { url: 'http://localhost/admin/users-rbac' });

    try {
      const document = dom.window.document;
      const userManager = document.querySelector('[aria-labelledby="local-user-manager-heading"]');
      const editor = document.querySelector('[aria-label="Custom role editor"]');

      expect(response.status).toBe(200);
      expect(userManager?.textContent).toContain('Local users');
      expect(userManager?.querySelector('form[aria-label="Create local user"]')).not.toBeNull();
      expect(userManager?.querySelector('input[name="email"][type="email"]')).not.toBeNull();
      expect(userManager?.querySelector('input[name="displayName"]')).not.toBeNull();
      const passwordInput = userManager?.querySelector(
        'input[name="password"][minlength="12"][autocomplete="new-password"]',
      );
      expect(passwordInput).not.toBeNull();
      expect(passwordInput?.hasAttribute('value')).toBe(false);
      expect(userManager?.querySelector('input[name="permissions"][value="jobs:read"]')).not.toBeNull();
      expect(userManager?.textContent).toContain('Create user');
      expect(userManager?.textContent).toContain('Refresh users');
      expect(editor?.textContent).toContain('Custom role editor');
      expect(editor?.querySelector('input[name="slug"]')).not.toBeNull();
      expect(editor?.querySelector('input[name="name"]')).not.toBeNull();
      expect(editor?.querySelector('input[name="permissions"][value="iam:roles:read"]')).not.toBeNull();
      expect(editor?.querySelector('input[name="permissions"][value="iam:roles:write"]')).not.toBeNull();
      expect(editor?.textContent).toContain('Create role');
      expect(editor?.textContent).toContain('Update selected role');
      expect(editor?.textContent).toContain('Disable selected role');
    } finally {
      dom.window.close();
    }
  });
});
