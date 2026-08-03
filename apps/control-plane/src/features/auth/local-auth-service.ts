import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  permissionCatalog,
  type AuthContext,
  type Permission,
  type TenantProjectScope,
} from '@helix/contracts';

import { randomUuidV7LikeId } from '../iam/token-secrets.js';
import type {
  SecurityAuditEvent,
  SecurityAuditSink,
} from '../iam/security-audit.js';
import {
  assertCanDelegatePermissions,
  assertProjectPermission,
} from '../iam/authorization.js';
import {
  dummyPasswordHash,
  hashPassword,
  verifyPassword,
} from './password-hasher.js';
import type {
  BootstrapAdminResult,
  BrowserSessionIdentity,
  BrowserSessionRecord,
  LocalAuthRepository,
  LocalMembershipRecord,
  LocalUserRecord,
} from './local-auth-repository.js';

const defaultIdleTtlMillis = 24 * 60 * 60 * 1000;
const defaultAbsoluteTtlMillis = 7 * 24 * 60 * 60 * 1000;
const defaultTouchIntervalMillis = 5 * 60 * 1000;
const minimumSessionSecretBytes = 32;
const catalogPermissions = new Set<string>(permissionCatalog);

export const defaultBootstrapAdminPermissions = [
  'admin:read',
  'project:read',
  'project:write',
  'billing:read',
  'iam:permissions:read',
  'iam:roles:read',
  'iam:roles:write',
  'iam:users:read',
  'iam:users:write',
  'jobs:create',
  'jobs:read',
  'workflows:create',
  'workflows:read',
  'workflows:update',
  'workflows:publish',
  'workflows:start',
  'schedules:create',
  'schedules:read',
  'schedules:update',
  'schedules:delete',
  'project_api_keys:create',
  'project_api_keys:read',
  'project_api_keys:revoke',
  'agents:register',
  'agents:read',
  'agents:revoke',
  'agents:claim',
  'audit:read',
] as const satisfies readonly Permission[];

export class LocalAuthConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocalAuthConfigurationError';
  }
}

export class LocalAuthValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocalAuthValidationError';
  }
}

export class LocalUserAlreadyExistsError extends Error {
  constructor() {
    super('A local user with this email already exists.');
    this.name = 'LocalUserAlreadyExistsError';
  }
}

export interface LocalAuthServiceOptions {
  readonly repository: LocalAuthRepository;
  readonly sessionSecret: string;
  readonly now?: () => Date;
  readonly generateId?: () => string;
  readonly generateToken?: () => string;
  readonly idleTtlMillis?: number;
  readonly absoluteTtlMillis?: number;
  readonly touchIntervalMillis?: number;
}

export interface BootstrapLocalAdminInput {
  readonly email: string;
  readonly password: string;
  readonly displayName: string;
  readonly tenantSlug?: string;
  readonly tenantName?: string;
  readonly organizationSlug?: string;
  readonly organizationName?: string;
  readonly projectSlug?: string;
  readonly projectName?: string;
}

export interface CreateLocalUserInput {
  readonly actorContext: AuthContext;
  readonly email: string;
  readonly password: string;
  readonly displayName: string;
  readonly tenantId: string;
  readonly organizationId: string;
  readonly projectId: string;
  readonly permissions: readonly Permission[];
}

export interface LocalUserAuditOptions {
  readonly actorContext: AuthContext;
  readonly auditSink: SecurityAuditSink;
}

export interface LocalLoginResult {
  readonly sessionToken: string;
  readonly csrfToken: string;
  readonly absoluteExpiresAt: Date;
  readonly auth: LocalBrowserAuthIdentity;
}

export interface LocalBrowserAuthIdentity {
  readonly tenantId: string;
  readonly projectId: string;
  readonly organizationId: string;
  readonly userId: string;
  readonly sessionId: string;
  readonly displayName: string;
  readonly email: string;
  readonly permissions: readonly Permission[];
  readonly csrfTokenHashSha256: string;
}

export class LocalAuthService {
  private readonly repository: LocalAuthRepository;
  private readonly sessionSecret: string;
  private readonly now: () => Date;
  private readonly generateId: () => string;
  private readonly generateToken: () => string;
  private readonly idleTtlMillis: number;
  private readonly absoluteTtlMillis: number;
  private readonly touchIntervalMillis: number;

  constructor(options: LocalAuthServiceOptions) {
    assertSessionSecret(options.sessionSecret);
    assertPositiveDuration(options.idleTtlMillis ?? defaultIdleTtlMillis, 'idle TTL');
    assertPositiveDuration(
      options.absoluteTtlMillis ?? defaultAbsoluteTtlMillis,
      'absolute TTL',
    );

    this.repository = options.repository;
    this.sessionSecret = options.sessionSecret;
    this.now = options.now ?? (() => new Date());
    this.generateId = options.generateId ?? (() => randomUuidV7LikeId(this.now()));
    this.generateToken = options.generateToken ?? (() => randomBytes(32).toString('base64url'));
    this.idleTtlMillis = options.idleTtlMillis ?? defaultIdleTtlMillis;
    this.absoluteTtlMillis = options.absoluteTtlMillis ?? defaultAbsoluteTtlMillis;
    this.touchIntervalMillis = options.touchIntervalMillis ?? defaultTouchIntervalMillis;

    if (this.idleTtlMillis > this.absoluteTtlMillis) {
      throw new LocalAuthConfigurationError('Session idle TTL cannot exceed absolute TTL.');
    }
  }

  async bootstrapAdmin(input: BootstrapLocalAdminInput): Promise<BootstrapAdminResult> {
    const now = this.now();
    const normalizedEmail = normalizeEmail(input.email);
    const passwordHashScrypt = await hashPassword(input.password);
    const userId = this.generateId();
    const membershipId = this.generateId();
    const tenantId = this.generateId();
    const organizationId = this.generateId();
    const projectId = this.generateId();
    const displayName = requireNonBlank(input.displayName, 'Display name');

    return this.repository.bootstrapAdmin({
      tenant: {
        id: tenantId,
        slug: normalizeSlug(input.tenantSlug ?? 'default'),
        name: requireNonBlank(input.tenantName ?? 'Helix', 'Tenant name'),
      },
      organization: {
        id: organizationId,
        slug: normalizeSlug(input.organizationSlug ?? 'default'),
        name: requireNonBlank(input.organizationName ?? 'Helix', 'Organization name'),
      },
      project: {
        id: projectId,
        slug: normalizeSlug(input.projectSlug ?? 'default'),
        name: requireNonBlank(input.projectName ?? 'Default', 'Project name'),
      },
      user: {
        id: userId,
        email: input.email.trim(),
        normalizedEmail,
        displayName,
        passwordHashScrypt,
        disabledAt: null,
        passwordChangedAt: now,
        createdAt: now,
        updatedAt: now,
      },
      membership: {
        id: membershipId,
        userId,
        tenantId,
        projectId,
        permissions: [...defaultBootstrapAdminPermissions],
        isDefault: true,
        disabledAt: null,
        createdAt: now,
        updatedAt: now,
      },
    });
  }

  async createUser(
    input: CreateLocalUserInput,
    auditSink?: SecurityAuditSink,
  ): Promise<LocalUserRecord> {
    assertProjectPermission(input.actorContext, input, 'iam:users:write');
    const normalizedEmail = normalizeEmail(input.email);

    if (await this.repository.findUserByNormalizedEmail(normalizedEmail)) {
      throw new LocalUserAlreadyExistsError();
    }

    const now = this.now();
    const userId = this.generateId();
    const user: LocalUserRecord = {
      id: userId,
      email: input.email.trim(),
      normalizedEmail,
      displayName: requireNonBlank(input.displayName, 'Display name'),
      passwordHashScrypt: await hashPassword(input.password),
      disabledAt: null,
      passwordChangedAt: now,
      createdAt: now,
      updatedAt: now,
    };
    const permissions = validatePermissions(input.permissions);
    assertCanDelegatePermissions(input.actorContext, permissions);
    const membership: LocalMembershipRecord = {
      id: this.generateId(),
      userId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      permissions,
      isDefault: true,
      disabledAt: null,
      createdAt: now,
      updatedAt: now,
    };

    if (auditSink === undefined) {
      await this.repository.insertUserWithMembership(
        user,
        membership,
        input.organizationId,
      );
    } else {
      const auditEvent: SecurityAuditEvent = {
        id: this.generateId(),
        tenantId: input.tenantId,
        projectId: input.projectId,
        actor: input.actorContext.principal,
        action: 'local_user.created',
        resourceType: 'local_user',
        resourceId: user.id,
        metadata: {
          email: user.email,
          displayName: user.displayName,
        },
        occurredAt: user.createdAt,
      };

      if (this.repository.insertUserWithMembershipAndAudit === undefined) {
        await this.repository.insertUserWithMembership(
          user,
          membership,
          input.organizationId,
        );
        await auditSink.record(auditEvent);
      } else {
        await this.repository.insertUserWithMembershipAndAudit(
          user,
          membership,
          input.organizationId,
          auditEvent,
        );
      }
    }
    return user;
  }

  async listUsers(
    actorContext: AuthContext,
    scope: TenantProjectScope,
  ): Promise<readonly LocalUserRecord[]> {
    assertProjectPermission(actorContext, scope, 'iam:users:read');
    return this.repository.listUsers(scope);
  }

  async login(email: string, password: string): Promise<LocalLoginResult | null> {
    let normalizedEmail: string;

    try {
      normalizedEmail = normalizeEmail(email);
    } catch {
      await verifyPassword(password, dummyPasswordHash);
      return null;
    }

    const user = await this.repository.findUserByNormalizedEmail(normalizedEmail);
    const passwordHash = user?.passwordHashScrypt ?? dummyPasswordHash;
    const passwordMatches = await verifyPassword(password, passwordHash);

    if (!passwordMatches || user === null || user.disabledAt !== null) {
      return null;
    }

    const membership = await this.repository.findDefaultMembership(user.id);

    if (membership === null || membership.disabledAt !== null) {
      return null;
    }

    const now = this.now();
    const absoluteExpiresAt = new Date(now.getTime() + this.absoluteTtlMillis);
    const idleExpiresAt = new Date(
      Math.min(now.getTime() + this.idleTtlMillis, absoluteExpiresAt.getTime()),
    );
    const sessionToken = this.generateToken();
    const csrfToken = this.generateToken();
    const session: BrowserSessionRecord = {
      id: this.generateId(),
      userId: user.id,
      membershipId: membership.id,
      tokenHashSha256: this.hashToken('session', sessionToken),
      csrfTokenHashSha256: this.hashToken('csrf', csrfToken),
      createdAt: now,
      lastSeenAt: now,
      idleExpiresAt,
      absoluteExpiresAt,
      revokedAt: null,
    };

    await this.repository.insertSession(session);

    const identity = await this.repository.findSessionIdentityByTokenHash(
      session.tokenHashSha256,
    );

    if (identity === null) {
      throw new Error('Newly created local browser session could not be loaded.');
    }

    return {
      sessionToken,
      csrfToken,
      absoluteExpiresAt,
      auth: toBrowserIdentity(identity),
    };
  }

  async authenticateSessionToken(token: string): Promise<LocalBrowserAuthIdentity | null> {
    if (token.length === 0 || token.length > 512) {
      return null;
    }

    const identity = await this.repository.findSessionIdentityByTokenHash(
      this.hashToken('session', token),
    );

    if (identity === null) {
      return null;
    }

    const now = this.now();
    const session = identity.session;
    const isExpired =
      session.revokedAt !== null ||
      identity.user.disabledAt !== null ||
      identity.membership.disabledAt !== null ||
      identity.user.passwordChangedAt.getTime() > session.createdAt.getTime() ||
      session.idleExpiresAt.getTime() <= now.getTime() ||
      session.absoluteExpiresAt.getTime() <= now.getTime();

    if (isExpired) {
      if (session.revokedAt === null) {
        await this.repository.revokeSession(session.id, now);
      }
      return null;
    }

    if (now.getTime() - session.lastSeenAt.getTime() >= this.touchIntervalMillis) {
      await this.repository.touchSession({
        sessionId: session.id,
        lastSeenAt: now,
        idleExpiresAt: new Date(
          Math.min(
            now.getTime() + this.idleTtlMillis,
            session.absoluteExpiresAt.getTime(),
          ),
        ),
      });
    }

    return toBrowserIdentity(identity);
  }

  verifyCsrfToken(identity: LocalBrowserAuthIdentity, token: string): boolean {
    if (token.length === 0 || token.length > 512) {
      return false;
    }

    const expected = Buffer.from(identity.csrfTokenHashSha256, 'hex');
    const presented = Buffer.from(this.hashToken('csrf', token), 'hex');

    return expected.length === presented.length && timingSafeEqual(expected, presented);
  }

  async logout(sessionToken: string): Promise<void> {
    const identity = await this.repository.findSessionIdentityByTokenHash(
      this.hashToken('session', sessionToken),
    );

    if (identity !== null && identity.session.revokedAt === null) {
      await this.repository.revokeSession(identity.session.id, this.now());
    }
  }

  async resetPassword(email: string, newPassword: string): Promise<boolean> {
    const user = await this.repository.findUserByNormalizedEmail(normalizeEmail(email));

    if (user === null) {
      await hashPassword(newPassword);
      return false;
    }

    const changedAt = this.now();
    const passwordHashScrypt = await hashPassword(newPassword);
    await this.repository.updatePassword({
      userId: user.id,
      passwordHashScrypt,
      changedAt,
    });
    await this.repository.revokeSessionsForUser(user.id, changedAt);
    return true;
  }

  async disableUser(
    userId: string,
    scope: TenantProjectScope,
    audit?: LocalUserAuditOptions,
  ): Promise<boolean> {
    if (audit !== undefined) {
      assertProjectPermission(audit.actorContext, scope, 'iam:users:write');
    }

    const user = (await this.repository.listUsers(scope)).find(
      (candidate) => candidate.id === userId,
    );

    if (user === undefined) {
      return false;
    }

    const disabledAt = this.now();
    const disableInput = {
      ...scope,
      userId,
      disabledAt,
    };

    if (audit === undefined) {
      return this.repository.disableUserProjectAccess(disableInput);
    } else {
      const auditEvent: SecurityAuditEvent = {
        id: this.generateId(),
        tenantId: scope.tenantId,
        projectId: scope.projectId,
        actor: audit.actorContext.principal,
        action: 'local_user.project_access_disabled',
        resourceType: 'local_user',
        resourceId: userId,
        metadata: { email: user.email, projectId: scope.projectId },
        occurredAt: disabledAt,
      };

      if (this.repository.disableUserProjectAccessWithAudit === undefined) {
        const disabled = await this.repository.disableUserProjectAccess(disableInput);

        if (disabled) {
          await audit.auditSink.record(auditEvent);
        }

        return disabled;
      } else {
        return this.repository.disableUserProjectAccessWithAudit(disableInput, auditEvent);
      }
    }
  }

  private hashToken(purpose: 'session' | 'csrf', token: string): string {
    return createHmac('sha256', this.sessionSecret)
      .update(`helix:${purpose}:`, 'utf8')
      .update(token, 'utf8')
      .digest('hex');
  }
}

function toBrowserIdentity(identity: BrowserSessionIdentity): LocalBrowserAuthIdentity {
  return {
    tenantId: identity.membership.tenantId,
    projectId: identity.membership.projectId,
    organizationId: identity.organizationId,
    userId: identity.user.id,
    sessionId: identity.session.id,
    displayName: identity.user.displayName,
    email: identity.user.email,
    permissions: [...identity.membership.permissions],
    csrfTokenHashSha256: identity.session.csrfTokenHashSha256,
  };
}

export function normalizeEmail(email: string): string {
  const normalized = email.trim().toLocaleLowerCase('en-US');

  if (
    normalized.length > 320 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(normalized)
  ) {
    throw new LocalAuthValidationError('A valid email address is required.');
  }

  return normalized;
}

function normalizeSlug(slug: string): string {
  const normalized = slug.trim().toLocaleLowerCase('en-US');

  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(normalized)) {
    throw new LocalAuthValidationError(
      'Slugs may contain lowercase letters, numbers, and single hyphens.',
    );
  }

  return normalized;
}

function requireNonBlank(value: string, label: string): string {
  const normalized = value.trim();

  if (normalized.length === 0 || normalized.length > 255) {
    throw new LocalAuthValidationError(`${label} is required and must be at most 255 characters.`);
  }

  return normalized;
}

function validatePermissions(permissions: readonly Permission[]): Permission[] {
  const normalized = [...new Set(permissions.map((permission) => permission.trim()))];

  if (
    normalized.length === 0 ||
    normalized.some(
      (permission) => permission.length === 0 || !catalogPermissions.has(permission),
    )
  ) {
    throw new LocalAuthValidationError(
      'Permissions must contain at least one unique entry from the Helix permission catalog.',
    );
  }

  return normalized as Permission[];
}

function assertSessionSecret(secret: string): void {
  if (
    Buffer.byteLength(secret, 'utf8') < minimumSessionSecretBytes ||
    secret.startsWith('replace-with-')
  ) {
    throw new LocalAuthConfigurationError(
      `HELIX_SESSION_SECRET must contain at least ${minimumSessionSecretBytes} non-placeholder bytes.`,
    );
  }
}

function assertPositiveDuration(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new LocalAuthConfigurationError(`Session ${label} must be a positive integer.`);
  }
}
