import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { processorAgentPermissions } from '@helix/contracts';

const csrfCookieName = 'helix_csrf';
const csrfHeaderName = 'x-csrf-token';

const projectApiKeyPermissionOptions = [
  { value: 'jobs:create', label: 'Create jobs' },
  { value: 'jobs:read', label: 'Read jobs' },
  { value: 'workflows:create', label: 'Create workflows' },
  { value: 'workflows:read', label: 'Read workflows' },
  { value: 'workflows:update', label: 'Update workflows' },
  { value: 'workflows:publish', label: 'Publish workflows' },
  { value: 'workflows:start', label: 'Start workflow runs' },
  { value: 'schedules:create', label: 'Create schedules' },
  { value: 'schedules:read', label: 'Read schedules' },
  { value: 'schedules:update', label: 'Update schedules' },
  { value: 'schedules:delete', label: 'Delete schedules' },
] as const;

const defaultProjectApiKeyPermissions = ['jobs:create', 'jobs:read'] as const;

interface ProjectApiKeySummary {
  readonly id: string;
  readonly name: string;
  readonly keyPrefix: string;
  readonly permissions: readonly string[];
  readonly revokedAt: string | null;
  readonly createdAt: string;
}

interface AgentSummary {
  readonly id: string;
  readonly name: string;
  readonly credentialPrefix: string;
  readonly permissions: readonly string[];
  readonly revokedAt: string | null;
  readonly createdAt: string;
}

interface ProjectApiKeyListResponse {
  readonly projectApiKeys: readonly ProjectApiKeySummary[];
}

interface AgentListResponse {
  readonly agents: readonly AgentSummary[];
}

interface CreatedProjectApiKey {
  readonly id: string;
  readonly keyPrefix: string;
  readonly token: string;
}

interface RegisteredAgentCredential {
  readonly id: string;
  readonly credentialPrefix: string;
  readonly registrationCredential: string;
}

type BrowserApiMethod = 'GET' | 'POST' | 'DELETE';

export interface BrowserApiRequest {
  readonly path: string;
  readonly method: BrowserApiMethod;
  readonly body?: Readonly<Record<string, unknown>>;
  readonly signal?: AbortSignal;
}

export async function requestBrowserApi<T>(request: BrowserApiRequest): Promise<T | null> {
  const headers: Record<string, string> = {};

  if (request.method !== 'GET') {
    headers[csrfHeaderName] = readCookieValue(csrfCookieName) ?? '';
  }

  if (request.body !== undefined) {
    headers['content-type'] = 'application/json';
  }

  const response = await fetch(request.path, {
    ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
    credentials: 'same-origin',
    headers,
    method: request.method,
    ...(request.signal === undefined ? {} : { signal: request.signal }),
  });

  if (!response.ok) {
    throw new BrowserApiRequestError(response.status, await readResponseError(response));
  }

  if (response.status === 204) {
    return null;
  }

  return await response.json() as T;
}

export class BrowserApiRequestError extends Error {
  readonly status: number;

  constructor(status: number, detail: string | null) {
    super(detail === null ? `Request failed with status ${status}.` : `Request failed: ${detail}.`);
    this.name = 'BrowserApiRequestError';
    this.status = status;
  }
}

export function ProjectApiKeyManager(): React.ReactElement {
  const [keys, setKeys] = useState<readonly ProjectApiKeySummary[]>([]);
  const [name, setName] = useState('');
  const [permissions, setPermissions] = useState<readonly string[]>(
    defaultProjectApiKeyPermissions,
  );
  const [issuedToken, setIssuedToken] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');

  const loadKeys = useCallback(async (signal?: AbortSignal): Promise<void> => {
    try {
      const response = await requestBrowserApi<ProjectApiKeyListResponse>({
        method: 'GET',
        path: '/browser/api/v1/project-api-keys',
        ...(signal === undefined ? {} : { signal }),
      });

      if (response !== null) {
        setKeys(response.projectApiKeys);
      }
      setError('');
    } catch (loadError) {
      if (signal?.aborted !== true) {
        setError(toUserMessage(loadError, 'Could not load project API keys.'));
      }
    } finally {
      if (signal?.aborted !== true) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    const abortController = new AbortController();
    void loadKeys(abortController.signal);
    return () => abortController.abort();
  }, [loadKeys]);

  async function handleCreate(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const trimmedName = name.trim();

    if (trimmedName.length === 0 || permissions.length === 0) {
      setError('Enter a name and select at least one permission.');
      return;
    }

    setSubmitting(true);
    setError('');
    setStatus('Creating project API key…');

    try {
      const created = await requestBrowserApi<CreatedProjectApiKey>({
        body: { name: trimmedName, permissions },
        method: 'POST',
        path: '/browser/api/v1/project-api-keys',
      });

      if (created !== null) {
        setIssuedToken(created.token);
      }
      setName('');
      setStatus('Project API key created. Copy the token now.');
      await loadKeys();
    } catch (createError) {
      setError(toUserMessage(createError, 'Could not create the project API key.'));
      setStatus('');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleRevoke(key: ProjectApiKeySummary): Promise<void> {
    if (!confirmRevocation(`Revoke project API key “${key.name}”?`)) {
      return;
    }

    setSubmitting(true);
    setError('');
    setStatus(`Revoking ${key.name}…`);

    try {
      await requestBrowserApi<never>({
        method: 'DELETE',
        path: `/browser/api/v1/project-api-keys/${encodeURIComponent(key.id)}`,
      });
      setStatus(`${key.name} was revoked.`);
      await loadKeys();
    } catch (revokeError) {
      setError(toUserMessage(revokeError, 'Could not revoke the project API key.'));
      setStatus('');
    } finally {
      setSubmitting(false);
    }
  }

  function togglePermission(permission: string): void {
    setPermissions((current) =>
      current.includes(permission)
        ? current.filter((candidate) => candidate !== permission)
        : [...current, permission],
    );
  }

  return (
    <section className="surface-panel credential-manager" aria-labelledby="project-api-key-manager">
      <div className="card-heading">
        <div>
          <p className="eyebrow">Machine access</p>
          <h2 id="project-api-key-manager">Project API keys</h2>
        </div>
        <StatusBadgeForCredential count={keys.filter((key) => key.revokedAt === null).length} />
      </div>
      <p>
        Create a least-privilege token for producers and automation. Stored records contain only
        a one-way token hash and the visible prefix.
      </p>

      <form className="credential-form" onSubmit={(event) => void handleCreate(event)}>
        <label className="field-stack" htmlFor="project-api-key-name">
          <span>Key name</span>
          <input
            id="project-api-key-name"
            name="name"
            type="text"
            required
            maxLength={128}
            autoComplete="off"
            value={name}
            onChange={(event) => setName(event.currentTarget.value)}
          />
        </label>
        <fieldset>
          <legend>Permissions</legend>
          <p className="field-help" id="project-api-key-permissions-help">
            Select only the operations this client needs.
          </p>
          <div className="permission-grid" aria-describedby="project-api-key-permissions-help">
            {projectApiKeyPermissionOptions.map((permission) => (
              <label key={permission.value}>
                <input
                  type="checkbox"
                  name="permissions"
                  value={permission.value}
                  checked={permissions.includes(permission.value)}
                  onChange={() => togglePermission(permission.value)}
                />
                <span>{permission.label}</span>
                <code>{permission.value}</code>
              </label>
            ))}
          </div>
        </fieldset>
        <button className="primary-button" type="submit" disabled={submitting}>
          {submitting ? 'Creating…' : 'Create API key'}
        </button>
      </form>

      {issuedToken === null ? null : (
        <OneTimeCredentialNotice
          id="new-project-api-key"
          label="New project API token"
          value={issuedToken}
          onDismiss={() => setIssuedToken(null)}
        />
      )}
      <RequestMessages error={error} status={status} />

      <CredentialList
        emptyLabel="No project API keys have been created."
        loading={loading}
        records={keys.map((key) => ({
          id: key.id,
          name: key.name,
          permissions: key.permissions,
          prefix: key.keyPrefix,
          revokedAt: key.revokedAt,
          createdAt: key.createdAt,
        }))}
        revokeLabel="Revoke API key"
        submitting={submitting}
        onRevoke={(id) => {
          const key = keys.find((candidate) => candidate.id === id);
          if (key !== undefined) void handleRevoke(key);
        }}
      />
    </section>
  );
}

export function AgentCredentialManager(): React.ReactElement {
  const [agents, setAgents] = useState<readonly AgentSummary[]>([]);
  const [name, setName] = useState('');
  const [issuedCredential, setIssuedCredential] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');

  const loadAgents = useCallback(async (signal?: AbortSignal): Promise<void> => {
    try {
      const response = await requestBrowserApi<AgentListResponse>({
        method: 'GET',
        path: '/browser/api/v1/agents',
        ...(signal === undefined ? {} : { signal }),
      });

      if (response !== null) {
        setAgents(response.agents);
      }
      setError('');
    } catch (loadError) {
      if (signal?.aborted !== true) {
        setError(toUserMessage(loadError, 'Could not load processor agents.'));
      }
    } finally {
      if (signal?.aborted !== true) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    const abortController = new AbortController();
    void loadAgents(abortController.signal);
    return () => abortController.abort();
  }, [loadAgents]);

  async function handleRegister(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const trimmedName = name.trim();

    if (trimmedName.length === 0) {
      setError('Enter an agent name.');
      return;
    }

    setSubmitting(true);
    setError('');
    setStatus('Registering processor agent…');

    try {
      const registered = await requestBrowserApi<RegisteredAgentCredential>({
        body: { name: trimmedName, permissions: processorAgentPermissions },
        method: 'POST',
        path: '/browser/api/v1/agents',
      });

      if (registered !== null) {
        setIssuedCredential(registered.registrationCredential);
      }
      setName('');
      setStatus('Processor agent registered. Copy the registration credential now.');
      await loadAgents();
    } catch (registerError) {
      setError(toUserMessage(registerError, 'Could not register the processor agent.'));
      setStatus('');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleRevoke(agent: AgentSummary): Promise<void> {
    if (!confirmRevocation(`Revoke processor agent “${agent.name}” and its tokens?`)) {
      return;
    }

    setSubmitting(true);
    setError('');
    setStatus(`Revoking ${agent.name}…`);

    try {
      await requestBrowserApi<never>({
        method: 'DELETE',
        path: `/browser/api/v1/agents/${encodeURIComponent(agent.id)}`,
      });
      setStatus(`${agent.name} and its active tokens were revoked.`);
      await loadAgents();
    } catch (revokeError) {
      setError(toUserMessage(revokeError, 'Could not revoke the processor agent.'));
      setStatus('');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section className="surface-panel credential-manager" aria-labelledby="processor-agent-manager">
      <div className="card-heading">
        <div>
          <p className="eyebrow">Processor identity</p>
          <h2 id="processor-agent-manager">Processor agents</h2>
        </div>
        <StatusBadgeForCredential count={agents.filter((agent) => agent.revokedAt === null).length} />
      </div>
      <p>
        Register an agent before starting a processor. The registration credential exchanges for
        short-lived agent tokens and is never shown again.
      </p>

      <form className="credential-form compact-form" onSubmit={(event) => void handleRegister(event)}>
        <label className="field-stack" htmlFor="processor-agent-name">
          <span>Agent name</span>
          <input
            id="processor-agent-name"
            name="name"
            type="text"
            required
            maxLength={128}
            autoComplete="off"
            value={name}
            onChange={(event) => setName(event.currentTarget.value)}
          />
        </label>
        <div className="fixed-permission" aria-label="Assigned permissions">
          <span>Permissions</span>
          <code>{processorAgentPermissions.join(' + ')}</code>
        </div>
        <button className="primary-button" type="submit" disabled={submitting}>
          {submitting ? 'Registering…' : 'Register agent'}
        </button>
      </form>

      {issuedCredential === null ? null : (
        <OneTimeCredentialNotice
          id="new-agent-registration-credential"
          label="New agent registration credential"
          value={issuedCredential}
          onDismiss={() => setIssuedCredential(null)}
        />
      )}
      <RequestMessages error={error} status={status} />

      <CredentialList
        emptyLabel="No processor agents have been registered."
        loading={loading}
        records={agents.map((agent) => ({
          id: agent.id,
          name: agent.name,
          permissions: agent.permissions,
          prefix: agent.credentialPrefix,
          revokedAt: agent.revokedAt,
          createdAt: agent.createdAt,
        }))}
        revokeLabel="Revoke agent"
        submitting={submitting}
        onRevoke={(id) => {
          const agent = agents.find((candidate) => candidate.id === id);
          if (agent !== undefined) void handleRevoke(agent);
        }}
      />
    </section>
  );
}

export function OneTimeCredentialNotice({
  id,
  label,
  onDismiss,
  value,
}: {
  readonly id: string;
  readonly label: string;
  readonly onDismiss: () => void;
  readonly value: string;
}): React.ReactElement {
  const helpId = `${id}-help`;

  return (
    <aside className="one-time-credential" aria-labelledby={`${id}-label`}>
      <div className="card-heading">
        <div>
          <p className="eyebrow">Shown once</p>
          <h3 id={`${id}-label`}>{label}</h3>
        </div>
        <button className="secondary-button" type="button" onClick={onDismiss}>
          I have copied it
        </button>
      </div>
      <p id={helpId}>Copy this value now. Helix cannot recover it after this notice is dismissed.</p>
      <label className="sr-only" htmlFor={id}>{label}</label>
      <input
        className="credential-value"
        id={id}
        type="text"
        value={value}
        readOnly
        autoComplete="off"
        spellCheck={false}
        aria-describedby={helpId}
        onFocus={(event) => event.currentTarget.select()}
      />
    </aside>
  );
}

interface CredentialListRecord {
  readonly id: string;
  readonly name: string;
  readonly prefix: string;
  readonly permissions: readonly string[];
  readonly revokedAt: string | null;
  readonly createdAt: string;
}

function CredentialList({
  emptyLabel,
  loading,
  onRevoke,
  records,
  revokeLabel,
  submitting,
}: {
  readonly emptyLabel: string;
  readonly loading: boolean;
  readonly onRevoke: (id: string) => void;
  readonly records: readonly CredentialListRecord[];
  readonly revokeLabel: string;
  readonly submitting: boolean;
}): React.ReactElement {
  if (loading) {
    return <p role="status">Loading credentials…</p>;
  }

  if (records.length === 0) {
    return <p className="empty-state">{emptyLabel}</p>;
  }

  return (
    <ul className="credential-list" aria-label="Existing credentials">
      {records.map((record) => {
        const revoked = record.revokedAt !== null;
        return (
          <li key={record.id}>
            <div className="card-heading">
              <div>
                <strong>{record.name}</strong>
                <p><code>{record.prefix}</code></p>
              </div>
              <span className={revoked ? 'status-badge status-gated' : 'status-badge status-ready'}>
                {revoked ? 'revoked' : 'active'}
              </span>
            </div>
            <dl className="credential-metadata">
              <div>
                <dt>Created</dt>
                <dd><time dateTime={record.createdAt}>{formatTimestamp(record.createdAt)}</time></dd>
              </div>
              <div>
                <dt>Permissions</dt>
                <dd>{record.permissions.join(', ')}</dd>
              </div>
            </dl>
            <button
              className="danger-button"
              type="button"
              disabled={revoked || submitting}
              aria-label={`${revokeLabel} ${record.name}`}
              onClick={() => onRevoke(record.id)}
            >
              {revoked ? 'Revoked' : revokeLabel}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function StatusBadgeForCredential({ count }: { readonly count: number }): React.ReactElement {
  return <span className="status-badge status-ready">{count} active</span>;
}

function RequestMessages({ error, status }: { readonly error: string; readonly status: string }): React.ReactElement | null {
  if (error.length > 0) {
    return <p className="error-message" role="alert">{error}</p>;
  }

  return status.length === 0 ? null : <p className="status-message" role="status">{status}</p>;
}

async function readResponseError(response: Response): Promise<string | null> {
  try {
    const body = await response.json() as { readonly error?: unknown };
    return typeof body.error === 'string' && body.error.length > 0 ? body.error : null;
  } catch {
    return null;
  }
}

function readCookieValue(name: string): string | null {
  const cookieSource = typeof document === 'undefined' ? '' : document.cookie;

  for (const part of cookieSource.split(';')) {
    const [rawName, ...rawValue] = part.split('=');

    if (rawName?.trim() === name) {
      return rawValue.join('=').trim();
    }
  }

  return null;
}

function confirmRevocation(message: string): boolean {
  return typeof window === 'undefined' || window.confirm(message);
}

function formatTimestamp(timestamp: string): string {
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? timestamp : date.toLocaleString();
}

function toUserMessage(error: unknown, fallback: string): string {
  return error instanceof BrowserApiRequestError ? error.message : fallback;
}
