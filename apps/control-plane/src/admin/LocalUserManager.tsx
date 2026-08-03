import { useCallback, useEffect, useState } from 'react';
import { permissionCatalog, type Permission } from '@helix/contracts';

const csrfCookieName = 'helix_csrf';
const csrfHeaderName = 'x-csrf-token';

const readOnlyPermissions = [
  'project:read',
  'jobs:read',
  'workflows:read',
  'schedules:read',
] as const satisfies readonly Permission[];

const operatorPermissions = [
  ...readOnlyPermissions,
  'jobs:create',
  'workflows:start',
] as const satisfies readonly Permission[];

const permissionGroups = groupPermissions(permissionCatalog);

export interface LocalUserSummary {
  readonly id: string;
  readonly email: string;
  readonly displayName: string;
  readonly disabledAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateLocalUserRequest {
  readonly email: string;
  readonly displayName: string;
  readonly password: string;
  readonly permissions: readonly Permission[];
}

export class LocalUserAdminRequestError extends Error {
  constructor(readonly status: number) {
    super(`Local user request failed with status ${status}.`);
    this.name = 'LocalUserAdminRequestError';
  }
}

export function LocalUserManager(): React.ReactElement {
  const [users, setUsers] = useState<readonly LocalUserSummary[]>([]);
  const [selectedPermissions, setSelectedPermissions] =
    useState<readonly Permission[]>(operatorPermissions);
  const [status, setStatus] = useState('Loading local users…');
  const [isLoading, setIsLoading] = useState(false);
  const [isCreating, setIsCreating] = useState(false);
  const [disablingUserId, setDisablingUserId] = useState<string | null>(null);

  const refreshUsers = useCallback(async (): Promise<void> => {
    setIsLoading(true);

    try {
      const nextUsers = await listLocalUsers();
      setUsers(nextUsers);
      setStatus(`Loaded ${nextUsers.length} local ${nextUsers.length === 1 ? 'user' : 'users'}.`);
    } catch (error) {
      setStatus(formatRequestError('Local users could not be loaded', error));
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshUsers();
  }, [refreshUsers]);

  async function handleCreateUser(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();

    if (selectedPermissions.length === 0) {
      setStatus('Select at least one permission before creating a user.');
      return;
    }

    const form = event.currentTarget;
    const formData = new FormData(form);
    const request: CreateLocalUserRequest = {
      email: String(formData.get('email') ?? ''),
      displayName: String(formData.get('displayName') ?? ''),
      password: String(formData.get('password') ?? ''),
      permissions: selectedPermissions,
    };

    setIsCreating(true);
    setStatus('Creating local user…');

    try {
      const createdUser = await createLocalUser(request);
      form.reset();
      setSelectedPermissions(operatorPermissions);
      setStatus(`Created ${createdUser.displayName}.`);
      await refreshUsers();
    } catch (error) {
      setStatus(formatRequestError('Local user could not be created', error));
    } finally {
      setIsCreating(false);
    }
  }

  async function handleDisableUser(user: LocalUserSummary): Promise<void> {
    if (
      typeof window !== 'undefined' &&
      !window.confirm(`Disable local user “${user.displayName}” and block their active sessions?`)
    ) {
      return;
    }

    setDisablingUserId(user.id);
    setStatus(`Disabling ${user.displayName}…`);

    try {
      await disableLocalUser(user.id);
      setStatus(`Disabled ${user.displayName}.`);
      await refreshUsers();
    } catch (error) {
      setStatus(formatRequestError('Local user could not be disabled', error));
    } finally {
      setDisablingUserId(null);
    }
  }

  function togglePermission(permission: Permission, checked: boolean): void {
    setSelectedPermissions((current) => {
      if (checked) {
        return current.includes(permission) ? current : [...current, permission];
      }

      return current.filter((candidate) => candidate !== permission);
    });
  }

  return (
    <section className="surface-panel local-user-manager" aria-labelledby="local-user-manager-heading">
      <h2 id="local-user-manager-heading">Local users</h2>
      <p>
        Create local sign-in accounts for this tenant and disable access when it is no
        longer needed. Passwords are sent only with the create request and are never
        displayed again.
      </p>

      <form
        className="local-user-form"
        aria-label="Create local user"
        onSubmit={(event) => void handleCreateUser(event)}
      >
        <div className="form-field-grid">
          <label>
            Email
            <input name="email" type="email" autoComplete="off" required />
          </label>
          <label>
            Display name
            <input name="displayName" type="text" autoComplete="off" required maxLength={128} />
          </label>
          <label>
            Temporary password
            <input
              name="password"
              type="password"
              autoComplete="new-password"
              required
              minLength={12}
              maxLength={4096}
              aria-describedby="local-user-password-hint"
            />
          </label>
        </div>
        <p id="local-user-password-hint" className="form-hint">
          Use at least 12 characters and deliver it through a secure channel. An
          administrator can reset a lost password with the offline reset command.
        </p>

        <fieldset className="permission-picker">
          <legend>Permissions</legend>
          <div className="permission-presets" aria-label="Permission presets">
            <button
              className="secondary-button"
              type="button"
              onClick={() => setSelectedPermissions(readOnlyPermissions)}
            >
              Read-only preset
            </button>
            <button
              className="secondary-button"
              type="button"
              onClick={() => setSelectedPermissions(operatorPermissions)}
            >
              Operator preset
            </button>
            <button
              className="secondary-button"
              type="button"
              onClick={() => setSelectedPermissions([])}
            >
              Clear selection
            </button>
          </div>
          <div className="permission-groups">
            {permissionGroups.map((group) => (
              <fieldset key={group.label}>
                <legend>{group.label}</legend>
                {group.permissions.map((permission) => (
                  <label key={permission}>
                    <input
                      name="permissions"
                      type="checkbox"
                      value={permission}
                      checked={selectedPermissions.includes(permission)}
                      onChange={(event) =>
                        togglePermission(permission, event.currentTarget.checked)
                      }
                    />
                    <span>{permission}</span>
                  </label>
                ))}
              </fieldset>
            ))}
          </div>
        </fieldset>

        <button type="submit" disabled={isCreating}>
          {isCreating ? 'Creating user…' : 'Create user'}
        </button>
      </form>

      <div className="local-user-list-heading">
        <h3>Existing users</h3>
        <button
          className="secondary-button"
          type="button"
          disabled={isLoading}
          onClick={() => void refreshUsers()}
        >
          {isLoading ? 'Refreshing…' : 'Refresh users'}
        </button>
      </div>

      {users.length === 0 ? (
        <p>No local users are available.</p>
      ) : (
        <div className="table-scroll" aria-busy={isLoading}>
          <table>
            <thead>
              <tr>
                <th scope="col">User</th>
                <th scope="col">Status</th>
                <th scope="col">Created</th>
                <th scope="col"><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody>
              {users.map((user) => {
                const isDisabled = user.disabledAt !== null;
                const isDisabling = disablingUserId === user.id;

                return (
                  <tr key={user.id}>
                    <td>
                      <strong>{user.displayName}</strong>
                      <span>{user.email}</span>
                    </td>
                    <td>{isDisabled ? 'Disabled' : 'Active'}</td>
                    <td><time dateTime={user.createdAt}>{formatDate(user.createdAt)}</time></td>
                    <td>
                      <button
                        className="secondary-button"
                        type="button"
                        disabled={isDisabled || isDisabling}
                        aria-label={`Disable ${user.displayName}`}
                        onClick={() => void handleDisableUser(user)}
                      >
                        {isDisabling ? 'Disabling…' : 'Disable'}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <p role="status" aria-live="polite">{status}</p>
    </section>
  );
}

export async function listLocalUsers(
  fetcher: typeof fetch = globalThis.fetch,
): Promise<readonly LocalUserSummary[]> {
  const response = await fetcher('/admin/api/v1/users', {
    credentials: 'same-origin',
  });

  assertSuccessfulResponse(response);
  const body = await response.json() as { readonly users?: readonly LocalUserSummary[] };
  return body.users ?? [];
}

export async function createLocalUser(
  request: CreateLocalUserRequest,
  fetcher: typeof fetch = globalThis.fetch,
): Promise<LocalUserSummary> {
  const response = await fetcher('/admin/api/v1/users', {
    body: JSON.stringify(request),
    credentials: 'same-origin',
    headers: mutationHeaders(),
    method: 'POST',
  });

  assertSuccessfulResponse(response);
  const body = await response.json() as { readonly user: LocalUserSummary };
  return body.user;
}

export async function disableLocalUser(
  userId: string,
  fetcher: typeof fetch = globalThis.fetch,
): Promise<void> {
  const response = await fetcher(
    `/admin/api/v1/users/${encodeURIComponent(userId)}`,
    {
      credentials: 'same-origin',
      headers: mutationHeaders(),
      method: 'DELETE',
    },
  );

  assertSuccessfulResponse(response);
}

function mutationHeaders(): Record<string, string> {
  return {
    'content-type': 'application/json',
    [csrfHeaderName]: readCookieValue(csrfCookieName) ?? '',
  };
}

function assertSuccessfulResponse(response: Response): void {
  if (!response.ok) {
    throw new LocalUserAdminRequestError(response.status);
  }
}

function formatRequestError(prefix: string, error: unknown): string {
  if (error instanceof LocalUserAdminRequestError) {
    if (error.status === 400) {
      return `${prefix}: check the fields or choose another account.`;
    }

    if (error.status === 403) {
      return `${prefix}: your account does not have the required permission.`;
    }

    if (error.status === 409) {
      return `${prefix}: that email address is already in use.`;
    }

    if (error.status === 503) {
      return `${prefix}: local authentication is not configured.`;
    }

    return `${prefix} (HTTP ${error.status}).`;
  }

  return `${prefix}. Check the connection and try again.`;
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

function groupPermissions(permissions: readonly Permission[]): readonly {
  readonly label: string;
  readonly permissions: readonly Permission[];
}[] {
  const groups = new Map<string, Permission[]>();

  for (const permission of permissions) {
    const label = permissionGroupLabel(permission);
    const group = groups.get(label) ?? [];
    group.push(permission);
    groups.set(label, group);
  }

  return [...groups.entries()].map(([label, groupedPermissions]) => ({
    label,
    permissions: groupedPermissions,
  }));
}

function permissionGroupLabel(permission: Permission): string {
  const namespace = permission.split(':', 1)[0];

  switch (namespace) {
    case 'admin':
    case 'iam':
      return 'Administration and access';
    case 'project':
    case 'billing':
      return 'Project and billing';
    case 'project_api_keys':
    case 'agents':
      return 'Machine access';
    case 'jobs':
      return 'Jobs';
    case 'workflows':
      return 'Workflows';
    case 'schedules':
      return 'Schedules';
    case 'audit':
      return 'Audit';
    default:
      return 'Other';
  }
}

function formatDate(value: string): string {
  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return value;
  }

  return date.toLocaleDateString();
}
