import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { Permission, TenantProjectScope } from '@helix/contracts';

import type { HelixDatabase } from '../../db/schema.js';
import {
  insertSecurityAuditEvent,
  type SecurityAuditEvent,
} from '../iam/security-audit.js';

export interface LocalUserRecord {
  readonly id: string;
  readonly email: string;
  readonly normalizedEmail: string;
  readonly displayName: string;
  readonly passwordHashScrypt: string;
  readonly disabledAt: Date | null;
  readonly passwordChangedAt: Date;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface LocalMembershipRecord {
  readonly id: string;
  readonly userId: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly permissions: readonly Permission[];
  readonly isDefault: boolean;
  readonly disabledAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface BrowserSessionRecord {
  readonly id: string;
  readonly userId: string;
  readonly membershipId: string;
  readonly tokenHashSha256: string;
  readonly csrfTokenHashSha256: string;
  readonly createdAt: Date;
  readonly lastSeenAt: Date;
  readonly idleExpiresAt: Date;
  readonly absoluteExpiresAt: Date;
  readonly revokedAt: Date | null;
}

export interface BrowserSessionIdentity {
  readonly session: BrowserSessionRecord;
  readonly user: LocalUserRecord;
  readonly membership: LocalMembershipRecord;
  readonly organizationId: string;
}

export interface DisableLocalUserProjectAccessInput extends TenantProjectScope {
  readonly userId: string;
  readonly disabledAt: Date;
}

export class LocalAuthBootstrapScopeMismatchError extends Error {
  constructor(
    readonly scope: 'tenant' | 'organization' | 'project',
    readonly configuredSlug: string,
    readonly existingSlugs: readonly string[],
  ) {
    const environmentName = {
      tenant: 'HELIX_BOOTSTRAP_TENANT_SLUG',
      organization: 'HELIX_BOOTSTRAP_ORGANIZATION_SLUG',
      project: 'HELIX_BOOTSTRAP_PROJECT_SLUG',
    }[scope];
    super(
      `Local-auth bootstrap found existing ${scope} data, but no ${scope} uses configured slug "${configuredSlug}". Set ${environmentName} to an existing slug (${existingSlugs.join(', ')}); no new scope was created.`,
    );
    this.name = 'LocalAuthBootstrapScopeMismatchError';
  }
}

export class LocalAuthBootstrapProjectOrganizationMismatchError extends Error {
  constructor(projectSlug: string) {
    super(
      `Local-auth bootstrap found project slug "${projectSlug}" under a different organization; no account or scope was created.`,
    );
    this.name = 'LocalAuthBootstrapProjectOrganizationMismatchError';
  }
}

export interface BootstrapAdminInput {
  readonly tenant: { readonly id: string; readonly slug: string; readonly name: string };
  readonly organization: { readonly id: string; readonly slug: string; readonly name: string };
  readonly project: { readonly id: string; readonly slug: string; readonly name: string };
  readonly user: LocalUserRecord;
  readonly membership: LocalMembershipRecord;
}

export type BootstrapAdminResult =
  | {
      readonly status: 'created';
      readonly tenantId: string;
      readonly organizationId: string;
      readonly projectId: string;
      readonly userId: string;
      readonly membershipId: string;
    }
  | { readonly status: 'already_configured' };

export interface LocalAuthRepository {
  bootstrapAdmin(input: BootstrapAdminInput): Promise<BootstrapAdminResult>;
  insertUserWithMembership(
    user: LocalUserRecord,
    membership: LocalMembershipRecord,
    organizationId: string,
  ): Promise<void>;
  insertUserWithMembershipAndAudit?(
    user: LocalUserRecord,
    membership: LocalMembershipRecord,
    organizationId: string,
    event: SecurityAuditEvent,
  ): Promise<void>;
  findUserByNormalizedEmail(normalizedEmail: string): Promise<LocalUserRecord | null>;
  findDefaultMembership(userId: string): Promise<LocalMembershipRecord | null>;
  listUsers(scope: TenantProjectScope): Promise<readonly LocalUserRecord[]>;
  insertSession(session: BrowserSessionRecord): Promise<void>;
  findSessionIdentityByTokenHash(
    tokenHashSha256: string,
  ): Promise<BrowserSessionIdentity | null>;
  touchSession(input: {
    readonly sessionId: string;
    readonly lastSeenAt: Date;
    readonly idleExpiresAt: Date;
  }): Promise<void>;
  revokeSession(sessionId: string, revokedAt: Date): Promise<void>;
  revokeSessionsForUser(userId: string, revokedAt: Date): Promise<void>;
  updatePassword(input: {
    readonly userId: string;
    readonly passwordHashScrypt: string;
    readonly changedAt: Date;
  }): Promise<void>;
  disableUserProjectAccess(input: DisableLocalUserProjectAccessInput): Promise<boolean>;
  disableUserProjectAccessWithAudit?(
    input: DisableLocalUserProjectAccessInput,
    event: SecurityAuditEvent,
  ): Promise<boolean>;
}

const bootstrapLockName = 'helix:local-auth:bootstrap-admin';

export class KyselyLocalAuthRepository implements LocalAuthRepository {
  constructor(private readonly db: Kysely<HelixDatabase>) {}

  async bootstrapAdmin(input: BootstrapAdminInput): Promise<BootstrapAdminResult> {
    return this.db.transaction().execute(async (transaction) => {
      await sql`select pg_advisory_xact_lock(hashtext(${bootstrapLockName}))`.execute(transaction);

      const existingUser = await transaction
        .selectFrom('local_users')
        .select('id')
        .limit(1)
        .executeTakeFirst();

      if (existingUser !== undefined) {
        return { status: 'already_configured' };
      }

      const tenantId = await ensureTenant(transaction, input);
      const organizationId = await ensureOrganization(transaction, input, tenantId);
      const projectId = await ensureProject(
        transaction,
        input,
        tenantId,
        organizationId,
      );
      const membership: LocalMembershipRecord = {
        ...input.membership,
        tenantId,
        projectId,
      };

      await insertUser(transaction, input.user);
      await insertMembership(transaction, membership);

      return {
        status: 'created',
        tenantId,
        organizationId,
        projectId,
        userId: input.user.id,
        membershipId: membership.id,
      };
    });
  }

  async insertUserWithMembership(
    user: LocalUserRecord,
    membership: LocalMembershipRecord,
    organizationId: string,
  ): Promise<void> {
    void organizationId;
    await this.db.transaction().execute(async (transaction) => {
      await insertUser(transaction, user);
      await insertMembership(transaction, membership);
    });
  }

  async insertUserWithMembershipAndAudit(
    user: LocalUserRecord,
    membership: LocalMembershipRecord,
    organizationId: string,
    event: SecurityAuditEvent,
  ): Promise<void> {
    void organizationId;
    await this.db.transaction().execute(async (transaction) => {
      await insertUser(transaction, user);
      await insertMembership(transaction, membership);
      await insertSecurityAuditEvent(transaction, event);
    });
  }

  async findUserByNormalizedEmail(normalizedEmail: string): Promise<LocalUserRecord | null> {
    const row = await this.db
      .selectFrom('local_users')
      .selectAll()
      .where('normalized_email', '=', normalizedEmail)
      .executeTakeFirst();

    return row === undefined ? null : toLocalUserRecord(row);
  }

  async findDefaultMembership(userId: string): Promise<LocalMembershipRecord | null> {
    const row = await this.db
      .selectFrom('user_project_memberships')
      .selectAll()
      .where('user_id', '=', userId)
      .where('is_default', '=', true)
      .where('disabled_at', 'is', null)
      .executeTakeFirst();

    return row === undefined ? null : toLocalMembershipRecord(row);
  }

  async listUsers(scope: TenantProjectScope): Promise<readonly LocalUserRecord[]> {
    const rows = await this.db
      .selectFrom('local_users as user')
      .innerJoin('user_project_memberships as membership', 'membership.user_id', 'user.id')
      .selectAll('user')
      .where('membership.tenant_id', '=', scope.tenantId)
      .where('membership.project_id', '=', scope.projectId)
      .where('membership.disabled_at', 'is', null)
      .orderBy('user.normalized_email', 'asc')
      .execute();

    const uniqueRows = new Map(rows.map((row) => [row.id, row]));
    return [...uniqueRows.values()].map(toLocalUserRecord);
  }

  async insertSession(session: BrowserSessionRecord): Promise<void> {
    await this.db
      .insertInto('browser_sessions')
      .values({
        id: session.id,
        user_id: session.userId,
        membership_id: session.membershipId,
        token_hash_sha256: session.tokenHashSha256,
        csrf_token_hash_sha256: session.csrfTokenHashSha256,
        created_at: session.createdAt,
        last_seen_at: session.lastSeenAt,
        idle_expires_at: session.idleExpiresAt,
        absolute_expires_at: session.absoluteExpiresAt,
        revoked_at: session.revokedAt,
      })
      .execute();
  }

  async findSessionIdentityByTokenHash(
    tokenHashSha256: string,
  ): Promise<BrowserSessionIdentity | null> {
    const row = await this.db
      .selectFrom('browser_sessions as session')
      .innerJoin(
        'user_project_memberships as membership',
        'membership.id',
        'session.membership_id',
      )
      .innerJoin('local_users as user', 'user.id', 'session.user_id')
      .innerJoin((join) =>
        join
          .selectFrom('projects')
          .select(['id', 'tenant_id', 'organization_id'])
          .as('project'),
        (join) =>
          join
            .onRef('project.id', '=', 'membership.project_id')
            .onRef('project.tenant_id', '=', 'membership.tenant_id'),
      )
      .select([
        'session.id as session_id',
        'session.user_id as session_user_id',
        'session.membership_id as session_membership_id',
        'session.token_hash_sha256 as session_token_hash_sha256',
        'session.csrf_token_hash_sha256 as session_csrf_token_hash_sha256',
        'session.created_at as session_created_at',
        'session.last_seen_at as session_last_seen_at',
        'session.idle_expires_at as session_idle_expires_at',
        'session.absolute_expires_at as session_absolute_expires_at',
        'session.revoked_at as session_revoked_at',
        'user.id as user_id',
        'user.email as user_email',
        'user.normalized_email as user_normalized_email',
        'user.display_name as user_display_name',
        'user.password_hash_scrypt as user_password_hash_scrypt',
        'user.disabled_at as user_disabled_at',
        'user.password_changed_at as user_password_changed_at',
        'user.created_at as user_created_at',
        'user.updated_at as user_updated_at',
        'membership.id as membership_id',
        'membership.user_id as membership_user_id',
        'membership.tenant_id as membership_tenant_id',
        'membership.project_id as membership_project_id',
        'membership.permissions_json as membership_permissions_json',
        'membership.is_default as membership_is_default',
        'membership.disabled_at as membership_disabled_at',
        'membership.created_at as membership_created_at',
        'membership.updated_at as membership_updated_at',
        'project.organization_id as organization_id',
      ])
      .where('session.token_hash_sha256', '=', tokenHashSha256)
      .executeTakeFirst();

    if (row === undefined) {
      return null;
    }

    return {
      session: {
        id: row.session_id,
        userId: row.session_user_id,
        membershipId: row.session_membership_id,
        tokenHashSha256: row.session_token_hash_sha256,
        csrfTokenHashSha256: row.session_csrf_token_hash_sha256,
        createdAt: row.session_created_at,
        lastSeenAt: row.session_last_seen_at,
        idleExpiresAt: row.session_idle_expires_at,
        absoluteExpiresAt: row.session_absolute_expires_at,
        revokedAt: row.session_revoked_at,
      },
      user: {
        id: row.user_id,
        email: row.user_email,
        normalizedEmail: row.user_normalized_email,
        displayName: row.user_display_name,
        passwordHashScrypt: row.user_password_hash_scrypt,
        disabledAt: row.user_disabled_at,
        passwordChangedAt: row.user_password_changed_at,
        createdAt: row.user_created_at,
        updatedAt: row.user_updated_at,
      },
      membership: {
        id: row.membership_id,
        userId: row.membership_user_id,
        tenantId: row.membership_tenant_id,
        projectId: row.membership_project_id,
        permissions: [...row.membership_permissions_json] as Permission[],
        isDefault: row.membership_is_default,
        disabledAt: row.membership_disabled_at,
        createdAt: row.membership_created_at,
        updatedAt: row.membership_updated_at,
      },
      organizationId: row.organization_id,
    };
  }

  async touchSession(input: {
    readonly sessionId: string;
    readonly lastSeenAt: Date;
    readonly idleExpiresAt: Date;
  }): Promise<void> {
    await this.db
      .updateTable('browser_sessions')
      .set({
        last_seen_at: input.lastSeenAt,
        idle_expires_at: input.idleExpiresAt,
      })
      .where('id', '=', input.sessionId)
      .where('revoked_at', 'is', null)
      .execute();
  }

  async revokeSession(sessionId: string, revokedAt: Date): Promise<void> {
    await this.db
      .updateTable('browser_sessions')
      .set({ revoked_at: revokedAt })
      .where('id', '=', sessionId)
      .where('revoked_at', 'is', null)
      .execute();
  }

  async revokeSessionsForUser(userId: string, revokedAt: Date): Promise<void> {
    await this.db
      .updateTable('browser_sessions')
      .set({ revoked_at: revokedAt })
      .where('user_id', '=', userId)
      .where('revoked_at', 'is', null)
      .execute();
  }

  async updatePassword(input: {
    readonly userId: string;
    readonly passwordHashScrypt: string;
    readonly changedAt: Date;
  }): Promise<void> {
    await this.db
      .updateTable('local_users')
      .set({
        password_hash_scrypt: input.passwordHashScrypt,
        password_changed_at: input.changedAt,
        updated_at: input.changedAt,
      })
      .where('id', '=', input.userId)
      .execute();
  }

  async disableUserProjectAccess(
    input: DisableLocalUserProjectAccessInput,
  ): Promise<boolean> {
    return this.db.transaction().execute((transaction) =>
      disableUserProjectAccess(transaction, input),
    );
  }

  async disableUserProjectAccessWithAudit(
    input: DisableLocalUserProjectAccessInput,
    event: SecurityAuditEvent,
  ): Promise<boolean> {
    return this.db.transaction().execute((transaction) =>
      disableUserProjectAccess(transaction, input, event),
    );
  }
}

type DatabaseTransaction = Transaction<HelixDatabase>;

async function ensureTenant(
  transaction: DatabaseTransaction,
  input: BootstrapAdminInput,
): Promise<string> {
  const existing = await transaction
    .selectFrom('tenants')
    .select('id')
    .where('slug', '=', input.tenant.slug)
    .executeTakeFirst();

  if (existing !== undefined) {
    return existing.id;
  }

  const existingTenants = await transaction
    .selectFrom('tenants')
    .select('slug')
    .orderBy('slug', 'asc')
    .limit(10)
    .execute();

  if (existingTenants.length > 0) {
    throw new LocalAuthBootstrapScopeMismatchError(
      'tenant',
      input.tenant.slug,
      existingTenants.map((tenant) => tenant.slug),
    );
  }

  await transaction.insertInto('tenants').values({
    id: input.tenant.id,
    slug: input.tenant.slug,
    name: input.tenant.name,
    created_at: input.user.createdAt,
    updated_at: input.user.createdAt,
  }).execute();
  return input.tenant.id;
}

async function ensureOrganization(
  transaction: DatabaseTransaction,
  input: BootstrapAdminInput,
  tenantId: string,
): Promise<string> {
  const existing = await transaction
    .selectFrom('organizations')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('slug', '=', input.organization.slug)
    .executeTakeFirst();

  if (existing !== undefined) {
    return existing.id;
  }

  const existingOrganizations = await transaction
    .selectFrom('organizations')
    .select('slug')
    .where('tenant_id', '=', tenantId)
    .orderBy('slug', 'asc')
    .limit(10)
    .execute();

  if (existingOrganizations.length > 0) {
    throw new LocalAuthBootstrapScopeMismatchError(
      'organization',
      input.organization.slug,
      existingOrganizations.map((organization) => organization.slug),
    );
  }

  await transaction.insertInto('organizations').values({
    id: input.organization.id,
    tenant_id: tenantId,
    slug: input.organization.slug,
    name: input.organization.name,
    created_at: input.user.createdAt,
    updated_at: input.user.createdAt,
  }).execute();
  return input.organization.id;
}

async function ensureProject(
  transaction: DatabaseTransaction,
  input: BootstrapAdminInput,
  tenantId: string,
  organizationId: string,
): Promise<string> {
  const existing = await transaction
    .selectFrom('projects')
    .select(['id', 'organization_id'])
    .where('tenant_id', '=', tenantId)
    .where('slug', '=', input.project.slug)
    .executeTakeFirst();

  if (existing !== undefined) {
    if (existing.organization_id !== organizationId) {
      throw new LocalAuthBootstrapProjectOrganizationMismatchError(input.project.slug);
    }

    return existing.id;
  }

  const existingProjects = await transaction
    .selectFrom('projects')
    .select('slug')
    .where('tenant_id', '=', tenantId)
    .orderBy('slug', 'asc')
    .limit(10)
    .execute();

  if (existingProjects.length > 0) {
    throw new LocalAuthBootstrapScopeMismatchError(
      'project',
      input.project.slug,
      existingProjects.map((project) => project.slug),
    );
  }

  await transaction.insertInto('projects').values({
    id: input.project.id,
    tenant_id: tenantId,
    organization_id: organizationId,
    slug: input.project.slug,
    name: input.project.name,
    status: 'active',
    created_at: input.user.createdAt,
    updated_at: input.user.createdAt,
  }).execute();
  return input.project.id;
}

async function insertUser(
  transaction: DatabaseTransaction,
  user: LocalUserRecord,
): Promise<void> {
  await transaction.insertInto('local_users').values({
    id: user.id,
    email: user.email,
    normalized_email: user.normalizedEmail,
    display_name: user.displayName,
    password_hash_scrypt: user.passwordHashScrypt,
    disabled_at: user.disabledAt,
    password_changed_at: user.passwordChangedAt,
    created_at: user.createdAt,
    updated_at: user.updatedAt,
  }).execute();
}

async function insertMembership(
  transaction: DatabaseTransaction,
  membership: LocalMembershipRecord,
): Promise<void> {
  await transaction.insertInto('user_project_memberships').values({
    id: membership.id,
    user_id: membership.userId,
    tenant_id: membership.tenantId,
    project_id: membership.projectId,
    permissions_json: JSON.stringify(membership.permissions),
    is_default: membership.isDefault,
    disabled_at: membership.disabledAt,
    created_at: membership.createdAt,
    updated_at: membership.updatedAt,
  }).execute();
}

async function disableUserProjectAccess(
  transaction: DatabaseTransaction,
  input: DisableLocalUserProjectAccessInput,
  auditEvent?: SecurityAuditEvent,
): Promise<boolean> {
  const user = await transaction
    .selectFrom('local_users')
    .select('id')
    .where('id', '=', input.userId)
    .forUpdate()
    .executeTakeFirst();

  if (user === undefined) {
    return false;
  }

  const membership = await transaction
    .selectFrom('user_project_memberships')
    .select(['id', 'is_default'])
    .where('user_id', '=', input.userId)
    .where('tenant_id', '=', input.tenantId)
    .where('project_id', '=', input.projectId)
    .where('disabled_at', 'is', null)
    .forUpdate()
    .executeTakeFirst();

  if (membership === undefined) {
    return false;
  }

  await transaction
    .updateTable('user_project_memberships')
    .set({
      disabled_at: input.disabledAt,
      is_default: false,
      updated_at: input.disabledAt,
    })
    .where('id', '=', membership.id)
    .where('disabled_at', 'is', null)
    .execute();
  await transaction
    .updateTable('browser_sessions')
    .set({ revoked_at: input.disabledAt })
    .where('membership_id', '=', membership.id)
    .where('revoked_at', 'is', null)
    .execute();

  const replacementDefault = await transaction
    .selectFrom('user_project_memberships')
    .select(['id', 'is_default'])
    .where('user_id', '=', input.userId)
    .where('disabled_at', 'is', null)
    .orderBy('is_default', 'desc')
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .limit(1)
    .executeTakeFirst();

  if (replacementDefault === undefined) {
    await transaction
      .updateTable('local_users')
      .set({ disabled_at: input.disabledAt, updated_at: input.disabledAt })
      .where('id', '=', input.userId)
      .execute();
    await transaction
      .updateTable('browser_sessions')
      .set({ revoked_at: input.disabledAt })
      .where('user_id', '=', input.userId)
      .where('revoked_at', 'is', null)
      .execute();
  } else if (!replacementDefault.is_default) {
    await transaction
      .updateTable('user_project_memberships')
      .set({ is_default: true, updated_at: input.disabledAt })
      .where('id', '=', replacementDefault.id)
      .where('disabled_at', 'is', null)
      .execute();
  }

  if (auditEvent !== undefined) {
    await insertSecurityAuditEvent(transaction, auditEvent);
  }

  return true;
}

function toLocalUserRecord(row: Selectable<HelixDatabase['local_users']>): LocalUserRecord {
  return {
    id: row.id,
    email: row.email,
    normalizedEmail: row.normalized_email,
    displayName: row.display_name,
    passwordHashScrypt: row.password_hash_scrypt,
    disabledAt: row.disabled_at,
    passwordChangedAt: row.password_changed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toLocalMembershipRecord(
  row: Selectable<HelixDatabase['user_project_memberships']>,
): LocalMembershipRecord {
  return {
    id: row.id,
    userId: row.user_id,
    tenantId: row.tenant_id,
    projectId: row.project_id,
    permissions: [...row.permissions_json] as Permission[],
    isDefault: row.is_default,
    disabledAt: row.disabled_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

interface InMemoryScope {
  readonly tenantId: string;
  readonly organizationId: string;
  readonly projectId: string;
}

export class InMemoryLocalAuthRepository implements LocalAuthRepository {
  private readonly users = new Map<string, LocalUserRecord>();
  private readonly memberships = new Map<string, LocalMembershipRecord>();
  private readonly sessions = new Map<string, BrowserSessionRecord>();
  private readonly scopes = new Map<string, InMemoryScope>();

  async bootstrapAdmin(input: BootstrapAdminInput): Promise<BootstrapAdminResult> {
    if (this.users.size > 0) {
      return { status: 'already_configured' };
    }

    this.users.set(input.user.id, cloneUser(input.user));
    this.memberships.set(input.membership.id, cloneMembership(input.membership));
    this.scopes.set(input.membership.id, {
      tenantId: input.membership.tenantId,
      organizationId: input.organization.id,
      projectId: input.membership.projectId,
    });

    return {
      status: 'created',
      tenantId: input.membership.tenantId,
      organizationId: input.organization.id,
      projectId: input.membership.projectId,
      userId: input.user.id,
      membershipId: input.membership.id,
    };
  }

  async insertUserWithMembership(
    user: LocalUserRecord,
    membership: LocalMembershipRecord,
    organizationId: string,
  ): Promise<void> {
    this.users.set(user.id, cloneUser(user));
    this.memberships.set(membership.id, cloneMembership(membership));
    this.scopes.set(membership.id, {
      tenantId: membership.tenantId,
      organizationId,
      projectId: membership.projectId,
    });
  }

  async findUserByNormalizedEmail(normalizedEmail: string): Promise<LocalUserRecord | null> {
    const user = [...this.users.values()].find(
      (candidate) => candidate.normalizedEmail === normalizedEmail,
    );
    return user === undefined ? null : cloneUser(user);
  }

  async findDefaultMembership(userId: string): Promise<LocalMembershipRecord | null> {
    const membership = [...this.memberships.values()].find(
      (candidate) =>
        candidate.userId === userId && candidate.isDefault && candidate.disabledAt === null,
    );
    return membership === undefined ? null : cloneMembership(membership);
  }

  async listUsers(scope: TenantProjectScope): Promise<readonly LocalUserRecord[]> {
    const userIds = new Set(
      [...this.memberships.values()]
        .filter(
          (membership) =>
            membership.tenantId === scope.tenantId &&
            membership.projectId === scope.projectId &&
            membership.disabledAt === null,
        )
        .map((membership) => membership.userId),
    );
    return [...this.users.values()]
      .filter((user) => userIds.has(user.id))
      .sort((left, right) => left.normalizedEmail.localeCompare(right.normalizedEmail))
      .map(cloneUser);
  }

  async insertSession(session: BrowserSessionRecord): Promise<void> {
    this.sessions.set(session.id, cloneSession(session));
  }

  async findSessionIdentityByTokenHash(
    tokenHashSha256: string,
  ): Promise<BrowserSessionIdentity | null> {
    const session = [...this.sessions.values()].find(
      (candidate) => candidate.tokenHashSha256 === tokenHashSha256,
    );

    if (session === undefined) {
      return null;
    }

    const user = this.users.get(session.userId);
    const membership = this.memberships.get(session.membershipId);
    const scope = this.scopes.get(session.membershipId);

    if (user === undefined || membership === undefined || scope === undefined) {
      return null;
    }

    return {
      session: cloneSession(session),
      user: cloneUser(user),
      membership: cloneMembership(membership),
      organizationId: scope.organizationId,
    };
  }

  async touchSession(input: {
    readonly sessionId: string;
    readonly lastSeenAt: Date;
    readonly idleExpiresAt: Date;
  }): Promise<void> {
    const session = this.sessions.get(input.sessionId);

    if (session !== undefined && session.revokedAt === null) {
      this.sessions.set(input.sessionId, {
        ...session,
        lastSeenAt: new Date(input.lastSeenAt),
        idleExpiresAt: new Date(input.idleExpiresAt),
      });
    }
  }

  async revokeSession(sessionId: string, revokedAt: Date): Promise<void> {
    const session = this.sessions.get(sessionId);

    if (session !== undefined && session.revokedAt === null) {
      this.sessions.set(sessionId, { ...session, revokedAt: new Date(revokedAt) });
    }
  }

  async revokeSessionsForUser(userId: string, revokedAt: Date): Promise<void> {
    for (const [id, session] of this.sessions) {
      if (session.userId === userId && session.revokedAt === null) {
        this.sessions.set(id, { ...session, revokedAt: new Date(revokedAt) });
      }
    }
  }

  async updatePassword(input: {
    readonly userId: string;
    readonly passwordHashScrypt: string;
    readonly changedAt: Date;
  }): Promise<void> {
    const user = this.users.get(input.userId);

    if (user !== undefined) {
      this.users.set(input.userId, {
        ...user,
        passwordHashScrypt: input.passwordHashScrypt,
        passwordChangedAt: new Date(input.changedAt),
        updatedAt: new Date(input.changedAt),
      });
    }
  }

  async disableUserProjectAccess(
    input: DisableLocalUserProjectAccessInput,
  ): Promise<boolean> {
    const user = this.users.get(input.userId);
    const membershipEntry = [...this.memberships.entries()].find(([, membership]) =>
      membership.userId === input.userId &&
      membership.tenantId === input.tenantId &&
      membership.projectId === input.projectId &&
      membership.disabledAt === null,
    );

    if (user === undefined || membershipEntry === undefined) {
      return false;
    }

    const [membershipId, membership] = membershipEntry;
    this.memberships.set(membershipId, {
      ...membership,
      disabledAt: new Date(input.disabledAt),
      isDefault: false,
      updatedAt: new Date(input.disabledAt),
    });

    for (const [sessionId, session] of this.sessions) {
      if (session.membershipId === membershipId && session.revokedAt === null) {
        this.sessions.set(sessionId, {
          ...session,
          revokedAt: new Date(input.disabledAt),
        });
      }
    }

    const remainingMemberships = [...this.memberships.entries()]
      .filter(([, candidate]) =>
        candidate.userId === input.userId && candidate.disabledAt === null,
      )
      .sort((left, right) => {
        if (left[1].isDefault !== right[1].isDefault) {
          return left[1].isDefault ? -1 : 1;
        }

        const createdOrder = left[1].createdAt.getTime() - right[1].createdAt.getTime();
        return createdOrder === 0 ? left[0].localeCompare(right[0]) : createdOrder;
      });
    const replacementDefault = remainingMemberships[0];

    if (replacementDefault === undefined) {
      this.users.set(input.userId, {
        ...user,
        disabledAt: new Date(input.disabledAt),
        updatedAt: new Date(input.disabledAt),
      });
      await this.revokeSessionsForUser(input.userId, input.disabledAt);
    } else if (!replacementDefault[1].isDefault) {
      this.memberships.set(replacementDefault[0], {
        ...replacementDefault[1],
        isDefault: true,
        updatedAt: new Date(input.disabledAt),
      });
    }

    return true;
  }
}

function cloneUser(user: LocalUserRecord): LocalUserRecord {
  return {
    ...user,
    disabledAt: user.disabledAt === null ? null : new Date(user.disabledAt),
    passwordChangedAt: new Date(user.passwordChangedAt),
    createdAt: new Date(user.createdAt),
    updatedAt: new Date(user.updatedAt),
  };
}

function cloneMembership(membership: LocalMembershipRecord): LocalMembershipRecord {
  return {
    ...membership,
    permissions: [...membership.permissions],
    disabledAt: membership.disabledAt === null ? null : new Date(membership.disabledAt),
    createdAt: new Date(membership.createdAt),
    updatedAt: new Date(membership.updatedAt),
  };
}

function cloneSession(session: BrowserSessionRecord): BrowserSessionRecord {
  return {
    ...session,
    createdAt: new Date(session.createdAt),
    lastSeenAt: new Date(session.lastSeenAt),
    idleExpiresAt: new Date(session.idleExpiresAt),
    absoluteExpiresAt: new Date(session.absoluteExpiresAt),
    revokedAt: session.revokedAt === null ? null : new Date(session.revokedAt),
  };
}
