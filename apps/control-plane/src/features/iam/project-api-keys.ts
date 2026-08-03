import type { Kysely, Selectable } from 'kysely';
import {
  permissionCatalog,
  type AuthContext,
  type Permission,
  type TenantProjectScope,
} from '@helix/contracts';

import type { HelixDatabase } from '../../db/schema.js';
import { assertCanDelegatePermissions, assertProjectPermission } from './authorization.js';
import {
  insertSecurityAuditEvent,
  type SecurityAuditEvent,
  type SecurityAuditSink,
} from './security-audit.js';
import {
  hashTokenSecret,
  parseDottedSecret,
  randomSecretPart,
  randomUuidV7LikeId,
  verifyTokenSecret,
} from './token-secrets.js';

export interface ProjectApiKeyRecord extends TenantProjectScope {
  readonly id: string;
  readonly name: string;
  readonly keyPrefix: string;
  readonly secretHashSha256: string;
  readonly permissions: readonly Permission[];
  readonly createdByType: string;
  readonly createdById: string;
  readonly revokedAt: Date | null;
  readonly revokedByType: string | null;
  readonly revokedById: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface ProjectApiKeyRepository {
  insert(record: ProjectApiKeyRecord): Promise<void>;
  insertWithAudit?(record: ProjectApiKeyRecord, event: SecurityAuditEvent): Promise<void>;
  findById(id: string): Promise<ProjectApiKeyRecord | null>;
  findByKeyPrefix(keyPrefix: string): Promise<ProjectApiKeyRecord | null>;
  list(input: TenantProjectScope): Promise<ProjectApiKeyRecord[]>;
  markRevoked(input: {
    readonly id: string;
    readonly revokedAt: Date;
    readonly revokedByType: string;
    readonly revokedById: string;
  }): Promise<void>;
  markRevokedWithAudit?(input: {
    readonly id: string;
    readonly revokedAt: Date;
    readonly revokedByType: string;
    readonly revokedById: string;
    readonly auditEvent: SecurityAuditEvent;
  }): Promise<void>;
}

export interface CreateProjectApiKeyInput extends TenantProjectScope {
  readonly name: string;
  readonly permissions: readonly Permission[];
}

export interface CreatedProjectApiKey {
  readonly id: string;
  readonly keyPrefix: string;
  readonly token: string;
}

export class ProjectApiKeyValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProjectApiKeyValidationError';
  }
}

export interface RevokeProjectApiKeyInput extends TenantProjectScope {
  readonly id: string;
}

export interface ProjectApiKeyServiceOptions {
  readonly repository: ProjectApiKeyRepository;
  readonly auditSink: SecurityAuditSink;
  readonly now?: () => Date;
  readonly generateId?: () => string;
  readonly generateSecretPart?: () => string;
}

export class KyselyProjectApiKeyRepository implements ProjectApiKeyRepository {
  private readonly db: Kysely<HelixDatabase>;

  constructor(db: Kysely<HelixDatabase>) {
    this.db = db;
  }

  async insert(record: ProjectApiKeyRecord): Promise<void> {
    await this.db
      .insertInto('project_api_keys')
      .values({
        id: record.id,
        tenant_id: record.tenantId,
        project_id: record.projectId,
        name: record.name,
        key_prefix: record.keyPrefix,
        secret_hash_sha256: record.secretHashSha256,
        permissions_json: JSON.stringify(record.permissions),
        created_by_type: record.createdByType,
        created_by_id: record.createdById,
        revoked_at: record.revokedAt,
        revoked_by_type: record.revokedByType,
        revoked_by_id: record.revokedById,
        created_at: record.createdAt,
        updated_at: record.updatedAt,
      })
      .execute();
  }

  async insertWithAudit(
    record: ProjectApiKeyRecord,
    event: SecurityAuditEvent,
  ): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      await new KyselyProjectApiKeyRepository(transaction).insert(record);
      await insertSecurityAuditEvent(transaction, event);
    });
  }

  async findById(id: string): Promise<ProjectApiKeyRecord | null> {
    const row = await this.db
      .selectFrom('project_api_keys')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();

    return row === undefined ? null : toProjectApiKeyRecord(row);
  }

  async findByKeyPrefix(keyPrefix: string): Promise<ProjectApiKeyRecord | null> {
    const row = await this.db
      .selectFrom('project_api_keys')
      .selectAll()
      .where('key_prefix', '=', keyPrefix)
      .executeTakeFirst();

    return row === undefined ? null : toProjectApiKeyRecord(row);
  }

  async list(input: TenantProjectScope): Promise<ProjectApiKeyRecord[]> {
    const rows = await this.db
      .selectFrom('project_api_keys')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('project_id', '=', input.projectId)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'asc')
      .execute();

    return rows.map(toProjectApiKeyRecord);
  }

  async markRevoked(input: {
    readonly id: string;
    readonly revokedAt: Date;
    readonly revokedByType: string;
    readonly revokedById: string;
  }): Promise<void> {
    await this.db
      .updateTable('project_api_keys')
      .set({
        revoked_at: input.revokedAt,
        revoked_by_type: input.revokedByType,
        revoked_by_id: input.revokedById,
        updated_at: input.revokedAt,
      })
      .where('id', '=', input.id)
      .execute();
  }

  async markRevokedWithAudit(input: {
    readonly id: string;
    readonly revokedAt: Date;
    readonly revokedByType: string;
    readonly revokedById: string;
    readonly auditEvent: SecurityAuditEvent;
  }): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      await new KyselyProjectApiKeyRepository(transaction).markRevoked(input);
      await insertSecurityAuditEvent(transaction, input.auditEvent);
    });
  }
}

export class ProjectApiKeyService {
  private readonly repository: ProjectApiKeyRepository;
  private readonly auditSink: SecurityAuditSink;
  private readonly now: () => Date;
  private readonly generateId: () => string;
  private readonly generateSecretPart: () => string;

  constructor(options: ProjectApiKeyServiceOptions) {
    this.repository = options.repository;
    this.auditSink = options.auditSink;
    this.now = options.now ?? (() => new Date());
    this.generateId = options.generateId ?? (() => randomUuidV7LikeId(this.now()));
    this.generateSecretPart = options.generateSecretPart ?? (() => randomSecretPart());
  }

  async createProjectApiKey(
    actorContext: AuthContext,
    input: CreateProjectApiKeyInput,
  ): Promise<CreatedProjectApiKey> {
    assertProjectPermission(actorContext, input, 'project_api_keys:create');
    assertNonBlankName(input.name);
    assertCatalogPermissions(input.permissions);
    assertCanDelegatePermissions(actorContext, input.permissions);

    const createdAt = this.now();
    const id = this.generateId();
    const keyPrefix = `hpx_${this.generateSecretPart()}`;
    const token = `${keyPrefix}.${this.generateSecretPart()}`;
    const record: ProjectApiKeyRecord = {
      id,
      tenantId: input.tenantId,
      projectId: input.projectId,
      name: input.name.trim(),
      keyPrefix,
      secretHashSha256: hashTokenSecret(token),
      permissions: [...input.permissions],
      createdByType: actorContext.principal.type,
      createdById: actorContext.principal.id,
      revokedAt: null,
      revokedByType: null,
      revokedById: null,
      createdAt,
      updatedAt: createdAt,
    };

    const auditEvent: SecurityAuditEvent = {
      id: this.generateId(),
      tenantId: input.tenantId,
      projectId: input.projectId,
      actor: actorContext.principal,
      action: 'project_api_key.created',
      resourceType: 'project_api_key',
      resourceId: id,
      metadata: {
        keyPrefix,
        permissions: [...input.permissions],
      },
      occurredAt: createdAt,
    };

    if (this.repository.insertWithAudit === undefined) {
      await this.repository.insert(record);
      await this.auditSink.record(auditEvent);
    } else {
      await this.repository.insertWithAudit(record, auditEvent);
    }

    return { id, keyPrefix, token };
  }

  async listProjectApiKeys(
    actorContext: AuthContext,
    input: TenantProjectScope,
  ): Promise<ProjectApiKeyRecord[]> {
    assertProjectPermission(actorContext, input, 'project_api_keys:read');
    return this.repository.list(input);
  }

  async authenticateProjectApiKey(token: string): Promise<AuthContext | null> {
    const parsedToken = parseDottedSecret(token, 'hpx_');

    if (parsedToken === null) {
      return null;
    }

    const record = await this.repository.findByKeyPrefix(parsedToken.publicPrefix);

    if (record === null || record.revokedAt !== null) {
      return null;
    }

    if (!await verifyTokenSecret(record.secretHashSha256, parsedToken.fullSecret)) {
      return null;
    }

    return {
      tenantId: record.tenantId,
      projectId: record.projectId,
      principal: {
        type: 'api_key',
        id: record.id,
      },
      permissions: [...record.permissions],
    };
  }

  async revokeProjectApiKey(
    actorContext: AuthContext,
    input: RevokeProjectApiKeyInput,
  ): Promise<void> {
    const record = await this.repository.findById(input.id);

    if (record === null) {
      return;
    }

    assertProjectPermission(actorContext, record, 'project_api_keys:revoke');
    assertProjectPermission(actorContext, input, 'project_api_keys:revoke');

    if (record.revokedAt !== null) {
      return;
    }

    const revokedAt = this.now();
    const revocation = {
      id: record.id,
      revokedAt,
      revokedByType: actorContext.principal.type,
      revokedById: actorContext.principal.id,
    };
    const auditEvent: SecurityAuditEvent = {
      id: this.generateId(),
      tenantId: record.tenantId,
      projectId: record.projectId,
      actor: actorContext.principal,
      action: 'project_api_key.revoked',
      resourceType: 'project_api_key',
      resourceId: record.id,
      metadata: {
        keyPrefix: record.keyPrefix,
      },
      occurredAt: revokedAt,
    };

    if (this.repository.markRevokedWithAudit === undefined) {
      await this.repository.markRevoked(revocation);
      await this.auditSink.record(auditEvent);
    } else {
      await this.repository.markRevokedWithAudit({ ...revocation, auditEvent });
    }
  }
}

function toProjectApiKeyRecord(
  row: Selectable<HelixDatabase['project_api_keys']>,
): ProjectApiKeyRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id,
    name: row.name,
    keyPrefix: row.key_prefix,
    secretHashSha256: row.secret_hash_sha256,
    permissions: [...row.permissions_json] as Permission[],
    createdByType: row.created_by_type,
    createdById: row.created_by_id,
    revokedAt: row.revoked_at,
    revokedByType: row.revoked_by_type,
    revokedById: row.revoked_by_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const catalogPermissions = new Set<string>(permissionCatalog);

function assertCatalogPermissions(permissions: readonly Permission[]): void {
  if (
    permissions.length === 0 ||
    new Set(permissions).size !== permissions.length ||
    permissions.some((permission) => !catalogPermissions.has(permission))
  ) {
    throw new ProjectApiKeyValidationError(
      'At least one permission from the Helix permission catalog is required.',
    );
  }
}

function assertNonBlankName(name: string): void {
  if (name.trim().length === 0 || name.length > 128) {
    throw new ProjectApiKeyValidationError(
      'API key name must be non-blank and at most 128 characters.',
    );
  }
}
