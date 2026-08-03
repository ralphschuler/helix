import type { Kysely, Selectable } from 'kysely';
import {
  permissionCatalog,
  type AuthContext,
  type Permission,
  type TenantProjectScope,
} from '@helix/contracts';

import type { HelixDatabase } from '../../db/schema.js';

import {
  assertCanDelegatePermissions,
  assertProjectPermission,
} from '../iam/authorization.js';
import {
  insertSecurityAuditEvent,
  type SecurityAuditEvent,
  type SecurityAuditSink,
} from '../iam/security-audit.js';
import {
  hashTokenSecret,
  parseDottedSecret,
  randomSecretPart,
  randomUuidV7LikeId,
  verifyTokenSecret,
} from '../iam/token-secrets.js';

const defaultTokenTtlMillis = 15 * 60 * 1000;

export interface AgentRecord extends TenantProjectScope {
  readonly id: string;
  readonly name: string;
  readonly credentialPrefix: string;
  readonly credentialHashSha256: string;
  readonly permissions: readonly Permission[];
  readonly createdByType: string;
  readonly createdById: string;
  readonly revokedAt: Date | null;
  readonly revokedByType: string | null;
  readonly revokedById: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface AgentTokenRecord extends TenantProjectScope {
  readonly id: string;
  readonly agentId: string;
  readonly tokenPrefix: string;
  readonly tokenHashSha256: string;
  readonly permissions: readonly Permission[];
  readonly expiresAt: Date;
  readonly revokedAt: Date | null;
  readonly createdAt: Date;
}

export interface AgentRepository {
  insertAgent(record: AgentRecord): Promise<void>;
  insertAgentWithAudit?(record: AgentRecord, event: SecurityAuditEvent): Promise<void>;
  findAgentById(id: string): Promise<AgentRecord | null>;
  findAgentByCredentialPrefix(credentialPrefix: string): Promise<AgentRecord | null>;
  listAgents(input: TenantProjectScope): Promise<AgentRecord[]>;
  markAgentRevoked(input: {
    readonly id: string;
    readonly revokedAt: Date;
    readonly revokedByType: string;
    readonly revokedById: string;
  }): Promise<void>;
  markAgentRevokedWithAudit?(input: {
    readonly id: string;
    readonly revokedAt: Date;
    readonly revokedByType: string;
    readonly revokedById: string;
    readonly auditEvent: SecurityAuditEvent;
  }): Promise<void>;
  insertAgentToken(record: AgentTokenRecord): Promise<void>;
  insertAgentTokenWithAudit?(
    record: AgentTokenRecord,
    event: SecurityAuditEvent,
  ): Promise<void>;
  findAgentTokenByPrefix(tokenPrefix: string): Promise<AgentTokenRecord | null>;
}

export interface RegisterAgentInput extends TenantProjectScope {
  readonly name: string;
  readonly permissions: readonly Permission[];
}

export interface RegisteredAgentCredential {
  readonly id: string;
  readonly credentialPrefix: string;
  readonly registrationCredential: string;
}

export interface IssuedAgentToken {
  readonly tokenId: string;
  readonly token: string;
  readonly expiresAt: Date;
}

export class AgentValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentValidationError';
  }
}

export interface RevokeAgentInput extends TenantProjectScope {
  readonly id: string;
}

export class KyselyAgentRepository implements AgentRepository {
  private readonly db: Kysely<HelixDatabase>;

  constructor(db: Kysely<HelixDatabase>) {
    this.db = db;
  }

  async insertAgent(record: AgentRecord): Promise<void> {
    await this.db
      .insertInto('agents')
      .values({
        id: record.id,
        tenant_id: record.tenantId,
        project_id: record.projectId,
        name: record.name,
        credential_prefix: record.credentialPrefix,
        credential_hash_sha256: record.credentialHashSha256,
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

  async insertAgentWithAudit(
    record: AgentRecord,
    event: SecurityAuditEvent,
  ): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      await new KyselyAgentRepository(transaction).insertAgent(record);
      await insertSecurityAuditEvent(transaction, event);
    });
  }

  async findAgentById(id: string): Promise<AgentRecord | null> {
    const row = await this.db
      .selectFrom('agents')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();

    return row === undefined ? null : toAgentRecord(row);
  }

  async findAgentByCredentialPrefix(credentialPrefix: string): Promise<AgentRecord | null> {
    const row = await this.db
      .selectFrom('agents')
      .selectAll()
      .where('credential_prefix', '=', credentialPrefix)
      .executeTakeFirst();

    return row === undefined ? null : toAgentRecord(row);
  }

  async listAgents(input: TenantProjectScope): Promise<AgentRecord[]> {
    const rows = await this.db
      .selectFrom('agents')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('project_id', '=', input.projectId)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'asc')
      .execute();

    return rows.map(toAgentRecord);
  }

  async markAgentRevoked(input: {
    readonly id: string;
    readonly revokedAt: Date;
    readonly revokedByType: string;
    readonly revokedById: string;
  }): Promise<void> {
    await this.db
      .updateTable('agents')
      .set({
        revoked_at: input.revokedAt,
        revoked_by_type: input.revokedByType,
        revoked_by_id: input.revokedById,
        updated_at: input.revokedAt,
      })
      .where('id', '=', input.id)
      .execute();
  }

  async markAgentRevokedWithAudit(input: {
    readonly id: string;
    readonly revokedAt: Date;
    readonly revokedByType: string;
    readonly revokedById: string;
    readonly auditEvent: SecurityAuditEvent;
  }): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      await new KyselyAgentRepository(transaction).markAgentRevoked(input);
      await insertSecurityAuditEvent(transaction, input.auditEvent);
    });
  }

  async insertAgentToken(record: AgentTokenRecord): Promise<void> {
    await this.db
      .insertInto('agent_tokens')
      .values({
        id: record.id,
        tenant_id: record.tenantId,
        project_id: record.projectId,
        agent_id: record.agentId,
        token_prefix: record.tokenPrefix,
        token_hash_sha256: record.tokenHashSha256,
        permissions_json: JSON.stringify(record.permissions),
        expires_at: record.expiresAt,
        revoked_at: record.revokedAt,
        created_at: record.createdAt,
      })
      .execute();
  }

  async insertAgentTokenWithAudit(
    record: AgentTokenRecord,
    event: SecurityAuditEvent,
  ): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      await new KyselyAgentRepository(transaction).insertAgentToken(record);
      await insertSecurityAuditEvent(transaction, event);
    });
  }

  async findAgentTokenByPrefix(tokenPrefix: string): Promise<AgentTokenRecord | null> {
    const row = await this.db
      .selectFrom('agent_tokens')
      .selectAll()
      .where('token_prefix', '=', tokenPrefix)
      .executeTakeFirst();

    return row === undefined ? null : toAgentTokenRecord(row);
  }
}

export interface AgentAuthServiceOptions {
  readonly repository: AgentRepository;
  readonly auditSink: SecurityAuditSink;
  readonly now?: () => Date;
  readonly generateId?: () => string;
  readonly generateSecretPart?: () => string;
  readonly tokenTtlMillis?: number;
}

export class AgentAuthService {
  private readonly repository: AgentRepository;
  private readonly auditSink: SecurityAuditSink;
  private readonly now: () => Date;
  private readonly generateId: () => string;
  private readonly generateSecretPart: () => string;
  private readonly tokenTtlMillis: number;

  constructor(options: AgentAuthServiceOptions) {
    this.repository = options.repository;
    this.auditSink = options.auditSink;
    this.now = options.now ?? (() => new Date());
    this.generateId = options.generateId ?? (() => randomUuidV7LikeId(this.now()));
    this.generateSecretPart = options.generateSecretPart ?? (() => randomSecretPart());
    this.tokenTtlMillis = options.tokenTtlMillis ?? defaultTokenTtlMillis;
  }

  async registerAgent(
    actorContext: AuthContext,
    input: RegisterAgentInput,
  ): Promise<RegisteredAgentCredential> {
    assertProjectPermission(actorContext, input, 'agents:register');
    assertNonBlankName(input.name);
    assertCatalogPermissions(input.permissions);
    assertCanDelegatePermissions(actorContext, input.permissions);

    const createdAt = this.now();
    const id = this.generateId();
    const credentialPrefix = `hag_${this.generateSecretPart()}`;
    const registrationCredential = `${credentialPrefix}.${this.generateSecretPart()}`;
    const record: AgentRecord = {
      id,
      tenantId: input.tenantId,
      projectId: input.projectId,
      name: input.name.trim(),
      credentialPrefix,
      credentialHashSha256: hashTokenSecret(registrationCredential),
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
      action: 'agent.registered',
      resourceType: 'agent',
      resourceId: id,
      metadata: {
        credentialPrefix,
        permissions: [...input.permissions],
      },
      occurredAt: createdAt,
    };

    if (this.repository.insertAgentWithAudit === undefined) {
      await this.repository.insertAgent(record);
      await this.auditSink.record(auditEvent);
    } else {
      await this.repository.insertAgentWithAudit(record, auditEvent);
    }

    return { id, credentialPrefix, registrationCredential };
  }

  async listAgents(
    actorContext: AuthContext,
    input: TenantProjectScope,
  ): Promise<AgentRecord[]> {
    assertProjectPermission(actorContext, input, 'agents:read');
    return this.repository.listAgents(input);
  }

  async exchangeRegistrationCredential(
    registrationCredential: string,
  ): Promise<IssuedAgentToken | null> {
    const parsedCredential = parseDottedSecret(registrationCredential, 'hag_');

    if (parsedCredential === null) {
      return null;
    }

    const agent = await this.repository.findAgentByCredentialPrefix(
      parsedCredential.publicPrefix,
    );

    if (agent === null || agent.revokedAt !== null) {
      return null;
    }

    if (!await verifyTokenSecret(agent.credentialHashSha256, parsedCredential.fullSecret)) {
      return null;
    }

    const createdAt = this.now();
    const tokenId = this.generateId();
    const tokenPrefix = `hat_${this.generateSecretPart()}`;
    const token = `${tokenPrefix}.${this.generateSecretPart()}`;
    const expiresAt = new Date(createdAt.getTime() + this.tokenTtlMillis);
    const tokenRecord: AgentTokenRecord = {
      id: tokenId,
      tenantId: agent.tenantId,
      projectId: agent.projectId,
      agentId: agent.id,
      tokenPrefix,
      tokenHashSha256: hashTokenSecret(token),
      permissions: [...agent.permissions],
      expiresAt,
      revokedAt: null,
      createdAt,
    };

    const auditEvent: SecurityAuditEvent = {
      id: this.generateId(),
      tenantId: agent.tenantId,
      projectId: agent.projectId,
      actor: {
        type: 'service',
        id: 'agent-registration-exchange',
      },
      action: 'agent_token.issued',
      resourceType: 'agent_token',
      resourceId: tokenId,
      metadata: {
        agentId: agent.id,
        tokenPrefix,
        expiresAt: expiresAt.toISOString(),
      },
      occurredAt: createdAt,
    };

    if (this.repository.insertAgentTokenWithAudit === undefined) {
      await this.repository.insertAgentToken(tokenRecord);
      await this.auditSink.record(auditEvent);
    } else {
      await this.repository.insertAgentTokenWithAudit(tokenRecord, auditEvent);
    }

    return { tokenId, token, expiresAt };
  }

  async authenticateAgentToken(token: string): Promise<AuthContext | null> {
    const parsedToken = parseDottedSecret(token, 'hat_');

    if (parsedToken === null) {
      return null;
    }

    const tokenRecord = await this.repository.findAgentTokenByPrefix(parsedToken.publicPrefix);

    if (
      tokenRecord === null ||
      tokenRecord.revokedAt !== null ||
      this.now().getTime() >= tokenRecord.expiresAt.getTime()
    ) {
      return null;
    }

    if (!await verifyTokenSecret(tokenRecord.tokenHashSha256, parsedToken.fullSecret)) {
      return null;
    }

    const agent = await this.repository.findAgentById(tokenRecord.agentId);

    if (agent === null || agent.revokedAt !== null) {
      return null;
    }

    return {
      tenantId: tokenRecord.tenantId,
      projectId: tokenRecord.projectId,
      principal: {
        type: 'agent_token',
        id: agent.id,
      },
      permissions: [...tokenRecord.permissions],
    };
  }

  async revokeAgent(actorContext: AuthContext, input: RevokeAgentInput): Promise<void> {
    const agent = await this.repository.findAgentById(input.id);

    if (agent === null) {
      return;
    }

    assertProjectPermission(actorContext, agent, 'agents:revoke');
    assertProjectPermission(actorContext, input, 'agents:revoke');

    if (agent.revokedAt !== null) {
      return;
    }

    const revokedAt = this.now();
    const revocation = {
      id: agent.id,
      revokedAt,
      revokedByType: actorContext.principal.type,
      revokedById: actorContext.principal.id,
    };
    const auditEvent: SecurityAuditEvent = {
      id: this.generateId(),
      tenantId: agent.tenantId,
      projectId: agent.projectId,
      actor: actorContext.principal,
      action: 'agent.revoked',
      resourceType: 'agent',
      resourceId: agent.id,
      metadata: {
        credentialPrefix: agent.credentialPrefix,
      },
      occurredAt: revokedAt,
    };

    if (this.repository.markAgentRevokedWithAudit === undefined) {
      await this.repository.markAgentRevoked(revocation);
      await this.auditSink.record(auditEvent);
    } else {
      await this.repository.markAgentRevokedWithAudit({ ...revocation, auditEvent });
    }
  }
}

function toAgentRecord(row: Selectable<HelixDatabase['agents']>): AgentRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id,
    name: row.name,
    credentialPrefix: row.credential_prefix,
    credentialHashSha256: row.credential_hash_sha256,
    permissions: row.permissions_json as readonly Permission[],
    createdByType: row.created_by_type,
    createdById: row.created_by_id,
    revokedAt: row.revoked_at,
    revokedByType: row.revoked_by_type,
    revokedById: row.revoked_by_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toAgentTokenRecord(row: Selectable<HelixDatabase['agent_tokens']>): AgentTokenRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id,
    agentId: row.agent_id,
    tokenPrefix: row.token_prefix,
    tokenHashSha256: row.token_hash_sha256,
    permissions: row.permissions_json as readonly Permission[],
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
  };
}

const catalogPermissions = new Set<string>(permissionCatalog);

function assertCatalogPermissions(permissions: readonly Permission[]): void {
  if (
    permissions.length === 0 ||
    new Set(permissions).size !== permissions.length ||
    permissions.some((permission) => !catalogPermissions.has(permission))
  ) {
    throw new AgentValidationError(
      'At least one permission from the Helix permission catalog is required.',
    );
  }
}

function assertNonBlankName(name: string): void {
  if (name.trim().length === 0 || name.length > 128) {
    throw new AgentValidationError('Agent name must be non-blank and at most 128 characters.');
  }
}
