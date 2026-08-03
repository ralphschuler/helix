import { describe, expect, it } from 'vitest';
import type { AuthContext, Permission, TenantProjectScope } from '@helix/contracts';

import { InMemoryLocalAuthRepository } from './local-auth-repository.js';
import {
  LocalAuthConfigurationError,
  LocalAuthService,
  defaultBootstrapAdminPermissions,
} from './local-auth-service.js';

const sessionSecret = 'test-session-secret-that-is-at-least-32-bytes-long';

function createFixture() {
  let now = new Date('2026-08-03T08:00:00.000Z');
  let nextId = 1;
  let nextToken = 1;
  const repository = new InMemoryLocalAuthRepository();
  const service = new LocalAuthService({
    repository,
    sessionSecret,
    now: () => new Date(now),
    generateId: () => `id-${nextId++}`,
    generateToken: () => `token-${nextToken++}`,
    idleTtlMillis: 60_000,
    absoluteTtlMillis: 5 * 60_000,
    touchIntervalMillis: 10_000,
  });

  return {
    repository,
    service,
    setNow(value: string) {
      now = new Date(value);
    },
  };
}

async function bootstrap(service: LocalAuthService) {
  return service.bootstrapAdmin({
    email: 'Admin@Example.com',
    password: 'correct horse battery staple',
    displayName: 'Helix Admin',
  });
}

function userAdminContext(
  scope: TenantProjectScope,
  permissions: readonly Permission[] = defaultBootstrapAdminPermissions,
): AuthContext {
  return {
    ...scope,
    principal: { type: 'user', id: `admin:${scope.projectId}` },
    permissions: [...permissions],
  };
}

describe('local browser authentication', () => {
  it('bootstraps exactly one local admin and authenticates a case-insensitive email', async () => {
    const { service } = createFixture();

    await expect(bootstrap(service)).resolves.toMatchObject({
      status: 'created',
      tenantId: 'id-3',
      organizationId: 'id-4',
      projectId: 'id-5',
    });
    await expect(bootstrap(service)).resolves.toEqual({ status: 'already_configured' });

    const login = await service.login(
      ' admin@example.COM ',
      'correct horse battery staple',
    );

    expect(login).not.toBeNull();
    expect(login?.auth).toMatchObject({
      email: 'Admin@Example.com',
      displayName: 'Helix Admin',
      permissions: defaultBootstrapAdminPermissions,
    });
    expect(login?.sessionToken).not.toBe(login?.csrfToken);
    expect(login && service.verifyCsrfToken(login.auth, login.csrfToken)).toBe(true);
    expect(login && service.verifyCsrfToken(login.auth, 'wrong-csrf-token')).toBe(false);
    await expect(
      service.authenticateSessionToken(login?.sessionToken ?? ''),
    ).resolves.toMatchObject({ userId: 'id-1' });
  });

  it('returns the same generic failure for wrong, unknown, and disabled accounts', async () => {
    const { service } = createFixture();
    const result = await bootstrap(service);
    expect(result.status).toBe('created');

    await expect(service.login('admin@example.com', 'wrong password value')).resolves.toBeNull();
    await expect(service.login('nobody@example.com', 'wrong password value')).resolves.toBeNull();

    if (result.status === 'created') {
      await service.disableUser(result.userId, {
        tenantId: result.tenantId,
        projectId: result.projectId,
      });
    }

    await expect(
      service.login('admin@example.com', 'correct horse battery staple'),
    ).resolves.toBeNull();
  });

  it('expires idle sessions, revokes logout, and invalidates sessions on password reset', async () => {
    const { service, setNow } = createFixture();
    await bootstrap(service);

    const first = await service.login('admin@example.com', 'correct horse battery staple');
    expect(first).not.toBeNull();
    await service.logout(first?.sessionToken ?? '');
    await expect(
      service.authenticateSessionToken(first?.sessionToken ?? ''),
    ).resolves.toBeNull();

    const second = await service.login('admin@example.com', 'correct horse battery staple');
    expect(second).not.toBeNull();
    await expect(
      service.resetPassword('admin@example.com', 'a different secure passphrase'),
    ).resolves.toBe(true);
    await expect(
      service.authenticateSessionToken(second?.sessionToken ?? ''),
    ).resolves.toBeNull();

    const third = await service.login('admin@example.com', 'a different secure passphrase');
    expect(third).not.toBeNull();
    setNow('2026-08-03T08:01:01.000Z');
    await expect(
      service.authenticateSessionToken(third?.sessionToken ?? ''),
    ).resolves.toBeNull();
  });

  it('supports admin-created users scoped to the bootstrap project', async () => {
    const { service } = createFixture();
    const scope = await bootstrap(service);
    expect(scope.status).toBe('created');

    if (scope.status !== 'created') {
      throw new Error('Expected a newly bootstrapped scope.');
    }

    await service.createUser({
      actorContext: {
        tenantId: scope.tenantId,
        projectId: scope.projectId,
        principal: { type: 'user', id: scope.userId },
        permissions: [...defaultBootstrapAdminPermissions],
      },
      email: 'operator@example.com',
      password: 'operator password is secure',
      displayName: 'Operator',
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      projectId: scope.projectId,
      permissions: ['project:read', 'jobs:read'],
    });

    await expect(
      service.login('operator@example.com', 'operator password is secure'),
    ).resolves.toMatchObject({
      auth: {
        displayName: 'Operator',
        tenantId: scope.tenantId,
        projectId: scope.projectId,
        permissions: ['project:read', 'jobs:read'],
      },
    });
    const projectScope = { tenantId: scope.tenantId, projectId: scope.projectId };
    await expect(
      service.listUsers(userAdminContext(projectScope), projectScope),
    ).resolves.toHaveLength(2);
  });

  it('does not let a user administrator delegate permissions they do not hold', async () => {
    const { service } = createFixture();
    const scope = await bootstrap(service);

    if (scope.status !== 'created') {
      throw new Error('Expected a newly bootstrapped scope.');
    }

    await expect(
      service.createUser({
        actorContext: {
          tenantId: scope.tenantId,
          projectId: scope.projectId,
          principal: { type: 'user', id: scope.userId },
          permissions: ['iam:users:write'],
        },
        email: 'escalated@example.com',
        password: 'operator password is secure',
        displayName: 'Escalated operator',
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        projectId: scope.projectId,
        permissions: ['jobs:create'],
      }),
    ).rejects.toMatchObject({ name: 'AuthorizationError', reason: 'missing_permission' });
    const projectScope = { tenantId: scope.tenantId, projectId: scope.projectId };
    await expect(
      service.listUsers(userAdminContext(projectScope), projectScope),
    ).resolves.toHaveLength(1);
  });

  it('isolates user administration by project and preserves other active memberships', async () => {
    const { repository, service } = createFixture();
    const bootstrapScope = await bootstrap(service);

    if (bootstrapScope.status !== 'created') {
      throw new Error('Expected a newly bootstrapped scope.');
    }

    const projectA = {
      tenantId: bootstrapScope.tenantId,
      projectId: bootstrapScope.projectId,
    };
    const projectB = {
      tenantId: bootstrapScope.tenantId,
      projectId: 'project-b',
    };
    const actorA = userAdminContext(projectA);
    const actorB = userAdminContext(projectB);
    const sharedUser = await service.createUser({
      actorContext: actorA,
      email: 'shared@example.com',
      password: 'shared user password is secure',
      displayName: 'Shared operator',
      tenantId: projectA.tenantId,
      organizationId: bootstrapScope.organizationId,
      projectId: projectA.projectId,
      permissions: ['project:read'],
    });
    const membershipCreatedAt = new Date('2026-08-03T08:00:01.000Z');
    await repository.insertUserWithMembership(
      sharedUser,
      {
        id: 'shared-project-b-membership',
        userId: sharedUser.id,
        tenantId: projectB.tenantId,
        projectId: projectB.projectId,
        permissions: ['project:read'],
        isDefault: false,
        disabledAt: null,
        createdAt: membershipCreatedAt,
        updatedAt: membershipCreatedAt,
      },
      'organization-b',
    );
    const projectBOnlyUser = await service.createUser({
      actorContext: actorB,
      email: 'project-b-only@example.com',
      password: 'project b user password is secure',
      displayName: 'Project B operator',
      tenantId: projectB.tenantId,
      organizationId: 'organization-b',
      projectId: projectB.projectId,
      permissions: ['project:read'],
    });
    const auditEvents: { readonly action: string; readonly projectId: string | null }[] = [];
    const auditSink = {
      async record(event: { readonly action: string; readonly projectId: string | null }) {
        auditEvents.push({ action: event.action, projectId: event.projectId });
      },
    };
    const sharedSession = await service.login(
      'shared@example.com',
      'shared user password is secure',
    );

    await expect(service.listUsers(actorA, projectA)).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: sharedUser.id })]),
    );
    await expect(service.listUsers(actorA, projectA)).resolves.not.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: projectBOnlyUser.id })]),
    );
    await expect(
      service.disableUser(projectBOnlyUser.id, projectA, {
        actorContext: actorA,
        auditSink,
      }),
    ).resolves.toBe(false);
    await expect(service.listUsers(actorB, projectB)).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: projectBOnlyUser.id })]),
    );

    await expect(
      service.disableUser(sharedUser.id, projectA, {
        actorContext: actorA,
        auditSink,
      }),
    ).resolves.toBe(true);
    await expect(service.listUsers(actorA, projectA)).resolves.not.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: sharedUser.id })]),
    );
    await expect(service.listUsers(actorB, projectB)).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: sharedUser.id })]),
    );
    await expect(repository.findUserByNormalizedEmail('shared@example.com')).resolves.toMatchObject({
      disabledAt: null,
    });
    await expect(
      service.authenticateSessionToken(sharedSession?.sessionToken ?? ''),
    ).resolves.toBeNull();
    await expect(
      service.login('shared@example.com', 'shared user password is secure'),
    ).resolves.toMatchObject({ auth: projectB });

    await expect(
      service.disableUser(sharedUser.id, projectB, {
        actorContext: actorB,
        auditSink,
      }),
    ).resolves.toBe(true);
    await expect(repository.findUserByNormalizedEmail('shared@example.com')).resolves.toMatchObject({
      disabledAt: expect.any(Date),
    });
    await expect(
      service.login('shared@example.com', 'shared user password is secure'),
    ).resolves.toBeNull();
    expect(auditEvents).toEqual([
      { action: 'local_user.project_access_disabled', projectId: projectA.projectId },
      { action: 'local_user.project_access_disabled', projectId: projectB.projectId },
    ]);
  });

  it('refuses a short server-side session secret', () => {
    expect(
      () =>
        new LocalAuthService({
          repository: new InMemoryLocalAuthRepository(),
          sessionSecret: 'too-short',
        }),
    ).toThrow(LocalAuthConfigurationError);
    expect(
      () =>
        new LocalAuthService({
          repository: new InMemoryLocalAuthRepository(),
          sessionSecret: 'replace-with-at-least-32-random-bytes',
        }),
    ).toThrow(/non-placeholder/u);
  });
});
