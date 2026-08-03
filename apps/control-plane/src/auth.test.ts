import { describe, expect, it } from 'vitest';
import type { AuthContext } from '@helix/contracts';

import {
  BrowserAuthConfigurationError,
  createDefaultBrowserAuthProvider,
  createLocalBrowserAuthProvider,
  createMockBrowserAuthProvider,
  csrfCookieName,
  csrfHeaderName,
  defaultMockAuthContext,
  localSessionCookieName,
  mockBrowserSessionHeader,
} from './features/auth/browser-auth.js';
import { InMemoryLocalAuthRepository } from './features/auth/local-auth-repository.js';
import {
  LocalAuthService,
  defaultBootstrapAdminPermissions,
} from './features/auth/local-auth-service.js';
import type { SecurityAuditEvent } from './features/iam/security-audit.js';
import { createApp, createProjectApiKeyApiAuthProvider } from './server/app.js';

describe('browser auth guard', () => {
  it('rejects unauthenticated admin SSR requests through the public HTTP interface', async () => {
    const response = await createApp().request('/admin');

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({
      error: 'unauthenticated_browser_session',
    });
  });

  it('loads tenant, organization, member, project, principal, and permission context from a mock browser session', async () => {
    const response = await createApp().request('/admin/api/v1/session', {
      headers: {
        [mockBrowserSessionHeader]: 'dev-session',
      },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      tenantId: defaultMockAuthContext.tenantId,
      projectId: defaultMockAuthContext.projectId,
      organizationId: defaultMockAuthContext.organizationId,
      memberId: defaultMockAuthContext.memberId,
      principal: defaultMockAuthContext.principal,
      permissions: defaultMockAuthContext.permissions,
      email: null,
      displayName: null,
    });
  });

  it('rejects unknown mock browser sessions', async () => {
    const response = await createApp().request('/admin', {
      headers: {
        [mockBrowserSessionHeader]: 'unknown-session',
      },
    });

    expect(response.status).toBe(401);
  });

  it('rejects authenticated admin SSR requests without admin read permission', async () => {
    const response = await createApp({
      browserAuthProvider: createMockBrowserAuthProvider({
        sessions: {
          'readless-session': {
            ...defaultMockAuthContext,
            sessionId: 'readless-session',
            permissions: [],
          },
        },
      }),
    }).request('/admin/jobs', {
      headers: {
        [mockBrowserSessionHeader]: 'readless-session',
      },
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: 'missing_admin_read_permission',
    });
  });

  it('denies cross-origin browser requests by default', async () => {
    const response = await createApp().request('/admin', {
      headers: {
        origin: 'https://evil.example',
        [mockBrowserSessionHeader]: 'dev-session',
      },
    });

    expect(response.status).toBe(403);
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
    await expect(response.json()).resolves.toMatchObject({
      error: 'browser_origin_not_allowed',
    });
  });

  it('answers same-origin preflight without requiring a browser session', async () => {
    const response = await createApp().request('http://localhost/admin/api/v1/session', {
      headers: {
        'access-control-request-method': 'POST',
        origin: 'http://localhost',
      },
      method: 'OPTIONS',
    });

    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBe('http://localhost');
    expect(response.headers.get('access-control-allow-headers')).toContain(csrfHeaderName);
  });

  it('rejects browser-authenticated mutations without a matching CSRF token', async () => {
    const response = await createApp().request('/admin/api/v1/session', {
      headers: {
        [mockBrowserSessionHeader]: 'dev-session',
      },
      method: 'POST',
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: 'invalid_csrf_token',
    });
  });

  it('lets browser-authenticated mutations reach routing when the CSRF header matches the CSRF cookie', async () => {
    const csrfToken = 'csrf-token-1';
    const response = await createApp().request('/admin/api/v1/session', {
      headers: {
        cookie: `${csrfCookieName}=${csrfToken}`,
        [csrfHeaderName]: csrfToken,
        [mockBrowserSessionHeader]: 'dev-session',
      },
      method: 'POST',
    });

    expect(response.status).toBe(404);
  });

  it('does not default to insecure mock browser auth in production', () => {
    expect(() =>
      createDefaultBrowserAuthProvider({ NODE_ENV: 'production' }),
    ).toThrow(BrowserAuthConfigurationError);
  });

  it('maps a verified local database session to the browser auth provider boundary', async () => {
    const authService = new LocalAuthService({
      repository: new InMemoryLocalAuthRepository(),
      sessionSecret: 'test-session-secret-that-is-at-least-32-bytes-long',
    });
    const bootstrap = await authService.bootstrapAdmin({
      email: 'admin@example.com',
      password: 'correct horse battery staple',
      displayName: 'Admin',
    });
    expect(bootstrap.status).toBe('created');
    const login = await authService.login(
      'admin@example.com',
      'correct horse battery staple',
    );
    expect(login).not.toBeNull();
    const provider = createLocalBrowserAuthProvider({ authService });

    const context = await provider.authenticate({
      headers: new Headers({
        cookie: `${localSessionCookieName}=${login?.sessionToken ?? ''}`,
      }),
      method: 'GET',
      url: new URL('http://localhost/admin'),
    });

    expect(context).toMatchObject({
      tenantId: bootstrap.status === 'created' ? bootstrap.tenantId : '',
      projectId: bootstrap.status === 'created' ? bootstrap.projectId : '',
      organizationId: bootstrap.status === 'created' ? bootstrap.organizationId : '',
      memberId: bootstrap.status === 'created' ? bootstrap.userId : '',
      principal: {
        type: 'user',
        id: bootstrap.status === 'created' ? bootstrap.userId : '',
      },
      email: 'admin@example.com',
      displayName: 'Admin',
    });
    expect(context?.verifyCsrfToken?.(login?.csrfToken ?? '')).toBe(true);
  });

  it('supports the complete local login, protected page, CSRF, and logout flow', async () => {
    const auditEvents: SecurityAuditEvent[] = [];
    const authService = new LocalAuthService({
      repository: new InMemoryLocalAuthRepository(),
      sessionSecret: 'test-session-secret-that-is-at-least-32-bytes-long',
    });
    await authService.bootstrapAdmin({
      email: 'admin@example.com',
      password: 'correct horse battery staple',
      displayName: 'Admin',
    });
    const app = createApp({
      browserAuthProvider: createLocalBrowserAuthProvider({ authService }),
      localAuthService: authService,
      securityAuditSink: {
        async record(event) {
          auditEvents.push(event);
        },
      },
    });

    const unauthenticatedPage = await app.request('/admin', {
      headers: { accept: 'text/html' },
    });
    expect(unauthenticatedPage.status).toBe(302);
    expect(unauthenticatedPage.headers.get('location')).toBe('/login?next=%2Fadmin');

    const loginPage = await app.request('/login?next=/admin');
    expect(loginPage.status).toBe(200);
    expect(loginPage.headers.get('cache-control')).toBe('no-store');
    const loginHtml = await loginPage.text();
    const loginCsrf = loginHtml.match(/name="csrfToken" value="([^"]+)"/u)?.[1];
    const loginCsrfCookie = readResponseCookie(loginPage, 'helix_login_csrf');
    expect(loginCsrf).toBeTruthy();
    expect(loginCsrfCookie).toBeTruthy();

    const loginResponse = await app.request('/auth/login', {
      body: new URLSearchParams({
        csrfToken: loginCsrf ?? '',
        email: 'admin@example.com',
        next: '/admin',
        password: 'correct horse battery staple',
      }),
      headers: {
        cookie: loginCsrfCookie ?? '',
        origin: 'http://localhost',
      },
      method: 'POST',
    });
    expect(loginResponse.status).toBe(303);
    expect(loginResponse.headers.get('location')).toBe('/admin');
    const sessionCookie = readResponseCookie(loginResponse, localSessionCookieName);
    const csrfCookie = readResponseCookie(loginResponse, csrfCookieName);
    expect(sessionCookie).toBeTruthy();
    expect(csrfCookie).toBeTruthy();

    const authenticatedPage = await app.request('/admin', {
      headers: {
        accept: 'text/html',
        cookie: joinCookies(sessionCookie, csrfCookie),
      },
    });
    expect(authenticatedPage.status).toBe(200);

    const csrfToken = csrfCookie?.slice(csrfCookie.indexOf('=') + 1) ?? '';
    const mutation = await app.request('/admin/api/v1/session', {
      headers: {
        cookie: joinCookies(sessionCookie, csrfCookie),
        [csrfHeaderName]: csrfToken,
      },
      method: 'POST',
    });
    expect(mutation.status).toBe(404);

    const createUser = await app.request('/admin/api/v1/users', {
      body: JSON.stringify({
        email: 'operator@example.com',
        password: 'operator password is secure',
        displayName: 'Operator',
        permissions: ['project:read', 'jobs:read'],
      }),
      headers: {
        'content-type': 'application/json',
        cookie: joinCookies(sessionCookie, csrfCookie),
        [csrfHeaderName]: csrfToken,
      },
      method: 'POST',
    });
    expect(createUser.status).toBe(201);
    const createdUser = await createUser.json() as { user: { id: string; email: string } };
    expect(createdUser.user).toMatchObject({ email: 'operator@example.com' });
    expect(JSON.stringify(createdUser)).not.toContain('password');

    const users = await app.request('/admin/api/v1/users', {
      headers: { cookie: joinCookies(sessionCookie, csrfCookie) },
    });
    expect(users.status).toBe(200);
    await expect(users.json()).resolves.toMatchObject({
      users: [
        { email: 'admin@example.com' },
        { email: 'operator@example.com' },
      ],
    });

    const disableUser = await app.request(
      `/admin/api/v1/users/${createdUser.user.id}`,
      {
        headers: {
          cookie: joinCookies(sessionCookie, csrfCookie),
          [csrfHeaderName]: csrfToken,
        },
        method: 'DELETE',
      },
    );
    expect(disableUser.status).toBe(204);
    expect(auditEvents.map((event) => event.action)).toEqual([
      'local_user.created',
      'local_user.project_access_disabled',
    ]);
    expect(auditEvents.map((event) => event.actor.id)).not.toContain(createdUser.user.id);
    expect(auditEvents.map((event) => event.resourceId)).toEqual([
      createdUser.user.id,
      createdUser.user.id,
    ]);

    const logout = await app.request('/auth/logout', {
      headers: {
        cookie: joinCookies(sessionCookie, csrfCookie),
        [csrfHeaderName]: csrfToken,
      },
      method: 'POST',
    });
    expect(logout.status).toBe(303);
    expect(logout.headers.get('location')).toBe('/login');

    const revokedSession = await app.request('/admin', {
      headers: { cookie: sessionCookie ?? '' },
    });
    expect(revokedSession.status).toBe(401);
  });

  it('keeps local-user list and disable operations inside the browser session project', async () => {
    const repository = new InMemoryLocalAuthRepository();
    const authService = new LocalAuthService({
      repository,
      sessionSecret: 'test-session-secret-that-is-at-least-32-bytes-long',
    });
    const bootstrap = await authService.bootstrapAdmin({
      email: 'admin-a@example.com',
      password: 'correct horse battery staple',
      displayName: 'Project A Admin',
    });

    if (bootstrap.status !== 'created') {
      throw new Error('Expected a newly bootstrapped scope.');
    }

    const projectBId = '01890f42-98c4-7cc3-aa5e-0c567f1d3b00';
    const browserPermissions = [...defaultBootstrapAdminPermissions];
    const actorB: AuthContext = {
      tenantId: bootstrap.tenantId,
      projectId: projectBId,
      principal: { type: 'user', id: 'project-b-admin' },
      permissions: browserPermissions,
    };
    const projectBUser = await authService.createUser({
      actorContext: actorB,
      email: 'project-b-only@example.com',
      password: 'project b user password is secure',
      displayName: 'Project B operator',
      tenantId: bootstrap.tenantId,
      organizationId: bootstrap.organizationId,
      projectId: projectBId,
      permissions: ['project:read'],
    });
    const auditEvents: SecurityAuditEvent[] = [];
    const app = createApp({
      browserAuthProvider: createMockBrowserAuthProvider({
        sessions: {
          'project-a-session': {
            tenantId: bootstrap.tenantId,
            projectId: bootstrap.projectId,
            organizationId: bootstrap.organizationId,
            memberId: bootstrap.userId,
            sessionId: 'project-a-session',
            principal: { type: 'user', id: bootstrap.userId },
            permissions: browserPermissions,
          },
          'project-b-session': {
            tenantId: bootstrap.tenantId,
            projectId: projectBId,
            organizationId: bootstrap.organizationId,
            memberId: 'project-b-admin',
            sessionId: 'project-b-session',
            principal: { type: 'user', id: 'project-b-admin' },
            permissions: browserPermissions,
          },
        },
      }),
      localAuthService: authService,
      securityAuditSink: {
        async record(event) {
          auditEvents.push(event);
        },
      },
    });

    const projectAUsers = await app.request('/admin/api/v1/users', {
      headers: { [mockBrowserSessionHeader]: 'project-a-session' },
    });
    expect(projectAUsers.status).toBe(200);
    await expect(projectAUsers.json()).resolves.toMatchObject({
      users: [{ email: 'admin-a@example.com' }],
    });

    const csrfToken = 'project-scope-csrf';
    const crossProjectDisable = await app.request(
      `/admin/api/v1/users/${projectBUser.id}`,
      {
        headers: {
          cookie: `${csrfCookieName}=${csrfToken}`,
          [csrfHeaderName]: csrfToken,
          [mockBrowserSessionHeader]: 'project-a-session',
        },
        method: 'DELETE',
      },
    );
    expect(crossProjectDisable.status).toBe(404);
    expect(auditEvents).toHaveLength(0);

    const projectBUsers = await app.request('/admin/api/v1/users', {
      headers: { [mockBrowserSessionHeader]: 'project-b-session' },
    });
    expect(projectBUsers.status).toBe(200);
    await expect(projectBUsers.json()).resolves.toMatchObject({
      users: [{ id: projectBUser.id, email: projectBUser.email }],
    });
  });

  it('sets __Host secure session cookies and rejects external login redirects', async () => {
    const authService = new LocalAuthService({
      repository: new InMemoryLocalAuthRepository(),
      sessionSecret: 'test-session-secret-that-is-at-least-32-bytes-long',
    });
    await authService.bootstrapAdmin({
      email: 'admin@example.com',
      password: 'correct horse battery staple',
      displayName: 'Admin',
    });
    const app = createApp({
      browserAuthProvider: createLocalBrowserAuthProvider({
        authService,
        sessionCookieName: '__Host-helix_session',
      }),
      localAuthService: authService,
      secureBrowserCookies: true,
    });
    const loginPage = await app.request('/login?next=https://evil.example/steal');
    const loginHtml = await loginPage.text();
    const loginCsrf = loginHtml.match(/name="csrfToken" value="([^"]+)"/u)?.[1] ?? '';
    const loginCsrfCookie = readResponseCookie(loginPage, 'helix_login_csrf') ?? '';
    const response = await app.request('/auth/login', {
      body: new URLSearchParams({
        csrfToken: loginCsrf,
        email: 'admin@example.com',
        next: 'https://evil.example/steal',
        password: 'correct horse battery staple',
      }),
      headers: { cookie: loginCsrfCookie },
      method: 'POST',
    });

    expect(response.headers.get('location')).toBe('/');
    expect(readRawSetCookies(response).join('\n')).toMatch(
      /__Host-helix_session=.*; Path=\/;.*SameSite=Lax; HttpOnly; Secure/u,
    );
  });
});

describe('machine API auth guard', () => {
  it('extracts bearer project API keys without accepting other auth schemes', async () => {
    const authContext: AuthContext = {
      tenantId: defaultMockAuthContext.tenantId,
      projectId: defaultMockAuthContext.projectId,
      principal: { type: 'api_key', id: 'project-api-key-1' },
      permissions: ['jobs:create', 'jobs:read'],
    };
    const provider = createProjectApiKeyApiAuthProvider({
      async authenticateProjectApiKey(token) {
        return token === 'hpx_public.secret' ? authContext : null;
      },
    });

    await expect(
      provider.authenticate({
        headers: new Headers({ authorization: 'Bearer hpx_public.secret' }),
        method: 'POST',
        url: new URL('http://localhost/api/v1/jobs'),
      }),
    ).resolves.toEqual(authContext);
    await expect(
      provider.authenticate({
        headers: new Headers({ authorization: 'Basic hpx_public.secret' }),
        method: 'POST',
        url: new URL('http://localhost/api/v1/jobs'),
      }),
    ).resolves.toBeNull();
    await expect(
      provider.authenticate({
        headers: new Headers(),
        method: 'POST',
        url: new URL('http://localhost/api/v1/jobs'),
      }),
    ).resolves.toBeNull();
  });
});

function readRawSetCookies(response: Response): string[] {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  return headers.getSetCookie?.() ?? [response.headers.get('set-cookie') ?? ''];
}

function readResponseCookie(response: Response, name: string): string | null {
  for (const header of readRawSetCookies(response)) {
    const match = header.match(new RegExp(`(?:^|,\\s*)${name}=([^;,]*)`, 'u'));

    if (match?.[1] !== undefined) {
      return `${name}=${match[1]}`;
    }
  }

  return null;
}

function joinCookies(...cookies: Array<string | null>): string {
  return cookies.filter((cookie): cookie is string => cookie !== null).join('; ');
}
