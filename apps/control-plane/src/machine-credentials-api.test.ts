import { describe, expect, it } from 'vitest';

import { processorAgentPermissions, type Permission } from '@helix/contracts';

import {
  AgentAuthService,
  type AgentRecord,
  type AgentRepository,
  type AgentTokenRecord,
} from './features/agents/agent-auth.js';
import {
  createMockBrowserAuthProvider,
  csrfCookieName,
  csrfHeaderName,
  defaultMockAuthContext,
  mockBrowserSessionHeader,
} from './features/auth/browser-auth.js';
import {
  ProjectApiKeyService,
  type ProjectApiKeyRecord,
  type ProjectApiKeyRepository,
} from './features/iam/project-api-keys.js';
import type {
  SecurityAuditEvent,
  SecurityAuditSink,
} from './features/iam/security-audit.js';
import { InMemoryJobRepository, JobService } from './features/jobs/job-service.js';
import {
  InMemoryProcessorRegistryRepository,
  ProcessorRegistryService,
} from './features/processors/processor-registry.js';
import { createApiAuthProvider, createApp } from './server/app.js';

interface TestScope {
  readonly tenantId: string;
  readonly projectId: string;
}

class MemoryApiKeyRepository implements ProjectApiKeyRepository {
  readonly records = new Map<string, ProjectApiKeyRecord>();

  async insert(record: ProjectApiKeyRecord): Promise<void> {
    this.records.set(record.id, record);
  }

  async findById(id: string): Promise<ProjectApiKeyRecord | null> {
    return this.records.get(id) ?? null;
  }

  async findByKeyPrefix(keyPrefix: string): Promise<ProjectApiKeyRecord | null> {
    return [...this.records.values()].find((record) => record.keyPrefix === keyPrefix) ?? null;
  }

  async list(input: TestScope): Promise<ProjectApiKeyRecord[]> {
    return [...this.records.values()].filter((record) => matchesScope(record, input));
  }

  async markRevoked(input: {
    readonly id: string;
    readonly revokedAt: Date;
    readonly revokedByType: string;
    readonly revokedById: string;
  }): Promise<void> {
    const record = this.records.get(input.id);

    if (record !== undefined) {
      this.records.set(input.id, {
        ...record,
        revokedAt: input.revokedAt,
        revokedByType: input.revokedByType,
        revokedById: input.revokedById,
        updatedAt: input.revokedAt,
      });
    }
  }
}

class MemoryAgentRepository implements AgentRepository {
  readonly agents = new Map<string, AgentRecord>();
  readonly tokens = new Map<string, AgentTokenRecord>();

  async insertAgent(record: AgentRecord): Promise<void> {
    this.agents.set(record.id, record);
  }

  async findAgentById(id: string): Promise<AgentRecord | null> {
    return this.agents.get(id) ?? null;
  }

  async findAgentByCredentialPrefix(prefix: string): Promise<AgentRecord | null> {
    return [...this.agents.values()].find((record) => record.credentialPrefix === prefix) ?? null;
  }

  async listAgents(input: TestScope): Promise<AgentRecord[]> {
    return [...this.agents.values()].filter((record) => matchesScope(record, input));
  }

  async markAgentRevoked(input: {
    readonly id: string;
    readonly revokedAt: Date;
    readonly revokedByType: string;
    readonly revokedById: string;
  }): Promise<void> {
    const record = this.agents.get(input.id);

    if (record !== undefined) {
      this.agents.set(input.id, {
        ...record,
        revokedAt: input.revokedAt,
        revokedByType: input.revokedByType,
        revokedById: input.revokedById,
        updatedAt: input.revokedAt,
      });
    }
  }

  async insertAgentToken(record: AgentTokenRecord): Promise<void> {
    this.tokens.set(record.id, record);
  }

  async findAgentTokenByPrefix(prefix: string): Promise<AgentTokenRecord | null> {
    return [...this.tokens.values()].find((record) => record.tokenPrefix === prefix) ?? null;
  }
}

class RecordingAuditSink implements SecurityAuditSink {
  readonly events: SecurityAuditEvent[] = [];

  async record(event: SecurityAuditEvent): Promise<void> {
    this.events.push(event);
  }
}

function sequence(values: readonly string[]): () => string {
  let index = 0;
  return () => {
    const value = values[index++];
    if (value === undefined) throw new Error('Sequence exhausted.');
    return value;
  };
}

function createCredentialApp() {
  const auditSink = new RecordingAuditSink();
  const projectApiKeyService = new ProjectApiKeyService({
    auditSink,
    repository: new MemoryApiKeyRepository(),
    generateId: sequence([
      '01890f42-98c4-7cc3-aa5e-0c567f1d4101',
      '01890f42-98c4-7cc3-aa5e-0c567f1d4102',
      '01890f42-98c4-7cc3-aa5e-0c567f1d4103',
    ]),
    generateSecretPart: sequence(['projectprefix', 'projectsecret']),
    now: () => new Date('2026-08-03T08:00:00.000Z'),
  });
  const agentAuthService = new AgentAuthService({
    auditSink,
    repository: new MemoryAgentRepository(),
    generateId: sequence([
      '01890f42-98c4-7cc3-aa5e-0c567f1d4201',
      '01890f42-98c4-7cc3-aa5e-0c567f1d4202',
      '01890f42-98c4-7cc3-aa5e-0c567f1d4203',
      '01890f42-98c4-7cc3-aa5e-0c567f1d4204',
      '01890f42-98c4-7cc3-aa5e-0c567f1d4205',
    ]),
    generateSecretPart: sequence([
      'agentprefix',
      'agentsecret',
      'tokenprefix',
      'tokensecret',
    ]),
    now: () => new Date('2026-08-03T08:00:00.000Z'),
  });
  const permissions: Permission[] = [
    'admin:read',
    'project:read',
    'jobs:create',
    'jobs:read',
    'project_api_keys:create',
    'project_api_keys:read',
    'project_api_keys:revoke',
    ...processorAgentPermissions,
    'agents:read',
    'agents:revoke',
  ];
  const processorRepository = new InMemoryProcessorRegistryRepository();
  const processorRegistryService = new ProcessorRegistryService({
    auditSink,
    repository: processorRepository,
    now: () => new Date('2026-08-03T08:00:00.000Z'),
  });
  const jobService = new JobService({
    processorRepository,
    repository: new InMemoryJobRepository(),
    now: () => new Date('2026-08-03T08:00:00.000Z'),
  });
  const app = createApp({
    agentAuthService,
    apiAuthProvider: createApiAuthProvider({
      agentTokenAuthenticator: agentAuthService,
      projectApiKeyAuthenticator: projectApiKeyService,
    }),
    browserAuthProvider: createMockBrowserAuthProvider({
      sessions: {
        admin: { ...defaultMockAuthContext, permissions, sessionId: 'admin' },
      },
    }),
    jobService,
    processorRegistryService,
    projectApiKeyService,
  });

  return { agentAuthService, app, auditSink, jobService, projectApiKeyService };
}

const browserMutationHeaders = {
  [csrfHeaderName]: 'csrf-token',
  [mockBrowserSessionHeader]: 'admin',
  'content-type': 'application/json',
  cookie: `${csrfCookieName}=csrf-token`,
  origin: 'http://localhost',
};

describe('machine credential browser APIs', () => {
  it('creates, lists, authenticates, and revokes a project API key', async () => {
    const { app, auditSink } = createCredentialApp();
    const created = await app.request('/browser/api/v1/project-api-keys', {
      body: JSON.stringify({ name: 'Producer', permissions: ['jobs:create', 'jobs:read'] }),
      headers: browserMutationHeaders,
      method: 'POST',
    });

    expect(created.status).toBe(201);
    expect(created.headers.get('cache-control')).toBe('no-store');
    const credential = await created.json() as { id: string; token: string };
    expect(credential.token).toBe('hpx_projectprefix.projectsecret');

    const listed = await app.request('/browser/api/v1/project-api-keys', {
      headers: { [mockBrowserSessionHeader]: 'admin' },
    });
    const listedBody = await listed.json();
    expect(listedBody).toMatchObject({
      projectApiKeys: [{ id: credential.id, keyPrefix: 'hpx_projectprefix' }],
    });
    expect(JSON.stringify(listedBody)).not.toContain('projectsecret');
    expect(JSON.stringify(listedBody)).not.toContain('secretHash');

    const authenticated = await app.request('/api/v1/jobs', {
      headers: { authorization: `Bearer ${credential.token}` },
    });
    expect(authenticated.status).toBe(200);

    expect((await app.request(`/browser/api/v1/project-api-keys/${credential.id}`, {
      headers: browserMutationHeaders,
      method: 'DELETE',
    })).status).toBe(204);
    expect((await app.request('/api/v1/jobs', {
      headers: { authorization: `Bearer ${credential.token}` },
    })).status).toBe(401);
    expect(auditSink.events.map((event) => event.action)).toContain('project_api_key.revoked');
  });

  it('runs the browser-created processor credential through registration, heartbeat, and claim', async () => {
    const { app, auditSink, jobService } = createCredentialApp();
    const registered = await app.request('/browser/api/v1/agents', {
      body: JSON.stringify({ name: 'Worker', permissions: processorAgentPermissions }),
      headers: browserMutationHeaders,
      method: 'POST',
    });
    expect(registered.status).toBe(201);
    const credential = await registered.json() as {
      id: string;
      registrationCredential: string;
    };

    const listed = await app.request('/browser/api/v1/agents', {
      headers: { [mockBrowserSessionHeader]: 'admin' },
    });
    const listedBody = await listed.json();
    expect(listedBody).toMatchObject({
      agents: [{ id: credential.id, credentialPrefix: 'hag_agentprefix' }],
    });
    expect(JSON.stringify(listedBody)).not.toContain('agentsecret');
    expect(JSON.stringify(listedBody)).not.toContain('credentialHash');

    const exchange = await app.request('/api/v1/agents/token', {
      body: JSON.stringify({ registrationCredential: credential.registrationCredential }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    });
    expect(exchange.status).toBe(200);
    const issued = await exchange.json() as { token: string };
    expect(issued.token).toBe('hat_tokenprefix.tokensecret');

    const processorRegistration = await app.request('/api/v1/processors/register', {
      body: JSON.stringify({
        capabilities: [{ name: 'render', version: '1' }],
        hardware: { gpu: false, memoryMb: 4096, cpuCores: 4 },
        region: 'eu-central-1',
        labels: { queue: 'default' },
        tags: ['worker'],
        routingExplanation: {
          eligible: true,
          reasons: ['worker ready'],
          matchedCapabilities: ['render'],
          rejectedConstraints: [],
          metadata: {},
        },
      }),
      headers: {
        authorization: `Bearer ${issued.token}`,
        'content-type': 'application/json',
      },
      method: 'POST',
    });
    expect(processorRegistration.status).toBe(201);
    const processorRegistrationBody = await processorRegistration.json() as {
      processor: { readonly id: string; readonly agentId: string };
    };
    expect(processorRegistrationBody.processor.agentId).toBe(credential.id);

    const heartbeat = await app.request(
      `/api/v1/processors/${processorRegistrationBody.processor.id}/heartbeat`,
      {
        body: JSON.stringify({ status: 'healthy', activeJobCount: 0 }),
        headers: {
          authorization: `Bearer ${issued.token}`,
          'content-type': 'application/json',
        },
        method: 'POST',
      },
    );
    expect(heartbeat.status).toBe(200);
    await expect(heartbeat.json()).resolves.toMatchObject({
      processor: {
        id: processorRegistrationBody.processor.id,
        healthStatus: 'healthy',
      },
    });

    const createdJob = await jobService.createJob(
      {
        tenantId: defaultMockAuthContext.tenantId,
        projectId: defaultMockAuthContext.projectId,
        principal: { type: 'service', id: 'integration-test-producer' },
        permissions: ['jobs:create'],
      },
      {
        tenantId: defaultMockAuthContext.tenantId,
        projectId: defaultMockAuthContext.projectId,
        idempotencyKey: 'processor-credential-integration-job',
        request: { constraints: { capability: 'render' } },
      },
    );

    const claim = await app.request('/api/v1/jobs/claim', {
      body: '{}',
      headers: {
        authorization: `Bearer ${issued.token}`,
        'content-type': 'application/json',
      },
      method: 'POST',
    });
    expect(claim.status).toBe(200);
    await expect(claim.json()).resolves.toMatchObject({
      claim: {
        job: { id: createdJob.job.id },
        lease: { agentId: credential.id },
      },
      rejection: null,
    });

    expect((await app.request(`/browser/api/v1/agents/${credential.id}`, {
      headers: browserMutationHeaders,
      method: 'DELETE',
    })).status).toBe(204);
    expect((await app.request('/api/v1/jobs/claim', {
      body: '{}',
      headers: {
        authorization: `Bearer ${issued.token}`,
        'content-type': 'application/json',
      },
      method: 'POST',
    })).status).toBe(401);
    expect(auditSink.events.map((event) => event.action)).toEqual([
      'agent.registered',
      'agent_token.issued',
      'processor.registered',
      'processor.heartbeat_reported',
      'agent.revoked',
    ]);
  });

  it('rejects malformed credential identifiers before querying Postgres', async () => {
    const { app } = createCredentialApp();

    expect((await app.request('/browser/api/v1/project-api-keys/not-a-uuid', {
      headers: browserMutationHeaders,
      method: 'DELETE',
    })).status).toBe(400);
    expect((await app.request('/browser/api/v1/agents/not-a-uuid', {
      headers: browserMutationHeaders,
      method: 'DELETE',
    })).status).toBe(400);
  });
});

function matchesScope(
  record: { readonly tenantId: string; readonly projectId: string },
  input: TestScope,
): boolean {
  return record.tenantId === input.tenantId && record.projectId === input.projectId;
}
