import { useState } from 'react';
import {
  Outlet,
  createMemoryHistory,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  useLoaderData,
} from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { permissionCatalog } from '@helix/contracts';

import { LogoutControl } from '../ui/LogoutControl.js';
import { LocalUserManager } from './LocalUserManager.js';
import {
  adminJobViewsQueryOptions,
  adminOpsDashboardQueryOptions,
  adminOverviewQueryOptions,
  findAdminSectionByPath,
  type AdminJobDetail,
  type AdminJobSummary,
  type AdminJobViewsResponse,
  type AdminOverview,
  type AdminSection,
} from './queries.js';

interface AdminRouterContext {
  readonly queryClient: QueryClient;
}

interface AdminSectionRouteData {
  readonly overview: AdminOverview;
  readonly section: AdminSection;
}

const rootRoute = createRootRouteWithContext<AdminRouterContext>()({
  component: AdminRoot,
});

const adminRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/admin',
  loader: async ({ context }): Promise<AdminOverview> =>
    context.queryClient.ensureQueryData(adminOverviewQueryOptions),
  component: AdminRoute,
});

const adminSectionRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/admin/$sectionId',
  loader: async ({ context, params }): Promise<AdminSectionRouteData> => {
    const overview = await context.queryClient.ensureQueryData(
      adminOverviewQueryOptions,
    );
    const sectionPath = `/admin/${params.sectionId}`;
    const section = findAdminSectionByPath(sectionPath);

    if (section === undefined) {
      throw new Error(`Unknown admin section: ${sectionPath}`);
    }

    return { overview, section };
  },
  component: AdminSectionRoute,
});

const routeTree = rootRoute.addChildren([adminRoute, adminSectionRoute]);

export function createAdminRouter(input: {
  readonly queryClient: QueryClient;
  readonly url: string;
}) {
  return createRouter({
    routeTree,
    context: {
      queryClient: input.queryClient,
    },
    history: createMemoryHistory({ initialEntries: [input.url] }),
    defaultPreload: 'intent',
  });
}

function AdminRoot(): React.ReactElement {
  return <Outlet />;
}

function AdminRoute(): React.ReactElement {
  const overview = useLoaderData({ from: adminRoute.id });

  return <AdminShell overview={overview} section={overview.sections[0]} />;
}

function AdminSectionRoute(): React.ReactElement {
  const { overview, section } = useLoaderData({ from: adminSectionRoute.id });

  return <AdminShell overview={overview} section={section} />;
}

function AdminShell({
  overview,
  section,
}: {
  readonly overview: AdminOverview;
  readonly section: AdminSection | undefined;
}): React.ReactElement {
  const activeSection = section ?? overview.sections[0];

  if (activeSection === undefined) {
    throw new Error('Admin shell requires at least one section.');
  }

  return (
    <main className="helix-shell" data-testid="admin-shell" aria-label="Helix admin shell">
      <header className="shell-header">
        <div>
          <p className="eyebrow">{overview.workspace}</p>
          <p className="shell-status">{overview.routeStatus}</p>
        </div>
        <LogoutControl />
      </header>
      <nav className="section-navigation" aria-label="Admin sections">
        <ul className="navigation-list">
          {overview.sections.map((navigationSection) => (
            <li key={navigationSection.id}>
              <a
                href={navigationSection.path}
                aria-current={
                  navigationSection.id === activeSection.id ? 'page' : undefined
                }
              >
                {navigationSection.label}
              </a>
            </li>
          ))}
        </ul>
      </nav>
      <section className="hero-panel" aria-labelledby="admin-page-heading">
        <p className="eyebrow">Admin section</p>
        <h1 id="admin-page-heading" data-testid="admin-page-heading">{activeSection.heading}</h1>
        <p>{activeSection.summary}</p>
        <p>{overview.rawDataPolicy}</p>
      </section>
      {activeSection.id === 'admin-jobs' ? <AdminJobViews /> : null}
      {activeSection.id === 'replay-dlq' ? <AdminDlqViews /> : null}
      {activeSection.id === 'admin-jobs' || activeSection.id === 'admin-workflows' || activeSection.id === 'health' ? (
        <AdminOpsDashboard />
      ) : null}
      {activeSection.id === 'users-rbac' ? (
        <div className="admin-management-grid">
          <LocalUserManager />
          <CustomRoleEditor />
        </div>
      ) : null}
      <section className="surface-panel" aria-labelledby="admin-disabled-controls">
        <h2 id="admin-disabled-controls">Disabled steering controls</h2>
        <p>
          Dangerous broker, replay, DLQ, and quota actions are visible for map
          completeness but cannot be submitted from this scaffold.
        </p>
        <ul>
          {overview.disabledControls.map((control) => {
            const reasonId = `${control.id}-reason`;

            return (
              <li key={control.id}>
                <button
                  type="button"
                  data-testid="admin-disabled-control"
                  disabled
                  aria-describedby={reasonId}
                >
                  {control.label}
                </button>
                <p id={reasonId}>{control.reason}</p>
              </li>
            );
          })}
        </ul>
      </section>
    </main>
  );
}

export type AdminJobViewsLoadState =
  | { readonly status: 'loading' }
  | { readonly status: 'error' }
  | { readonly status: 'ready'; readonly data: AdminJobViewsResponse };

export function AdminJobViews(): React.ReactElement {
  const query = useQuery(adminJobViewsQueryOptions);

  return (
    <section className="surface-panel" aria-label="Read-only job views">
      <h2>Read-only job views</h2>
      <p>Job status, attempt history, and lease history are loaded in read-only mode.</p>
      <p>Raw payloads, logs, and failure messages stay hidden.</p>
      <AdminJobViewsContent state={toJobViewsLoadState(query)} />
    </section>
  );
}

export function AdminDlqViews(): React.ReactElement {
  const query = useQuery(adminJobViewsQueryOptions);

  return (
    <section className="surface-panel" aria-label="Read-only DLQ entries">
      <h2>Read-only DLQ entries</h2>
      <p>Dead-lettered jobs and their attempt and lease history are loaded in read-only mode.</p>
      <p>DLQ mutation and redrive controls remain disabled.</p>
      <AdminDlqViewsContent state={toJobViewsLoadState(query)} />
    </section>
  );
}

export function AdminJobViewsContent({
  state,
}: {
  readonly state: AdminJobViewsLoadState;
}): React.ReactElement {
  if (state.status === 'loading') {
    return <p className="status-message" role="status">Loading job status and history…</p>;
  }

  if (state.status === 'error') {
    return (
      <p className="error-message" role="alert">
        Job status and history could not be loaded. Try again later.
      </p>
    );
  }

  return (
    <JobHistoryResults
      data={state.data}
      emptyMessage="No jobs are available for this project."
      jobs={state.data.jobs}
      listLabel="Project jobs"
    />
  );
}

export function AdminDlqViewsContent({
  state,
}: {
  readonly state: AdminJobViewsLoadState;
}): React.ReactElement {
  if (state.status === 'loading') {
    return <p className="status-message" role="status">Loading DLQ entries…</p>;
  }

  if (state.status === 'error') {
    return (
      <p className="error-message" role="alert">
        DLQ entries could not be loaded. Try again later.
      </p>
    );
  }

  return (
    <JobHistoryResults
      data={state.data}
      emptyMessage="No dead-lettered jobs are available for this project."
      jobs={state.data.dlq}
      listLabel="Dead-lettered jobs"
    />
  );
}

function JobHistoryResults({
  data,
  emptyMessage,
  jobs,
  listLabel,
}: {
  readonly data: AdminJobViewsResponse;
  readonly emptyMessage: string;
  readonly jobs: readonly AdminJobSummary[];
  readonly listLabel: string;
}): React.ReactElement {
  if (jobs.length === 0) {
    return <p className="empty-state">{emptyMessage}</p>;
  }

  return (
    <>
      <p className="status-message" role="status">
        Loaded {jobs.length} {jobs.length === 1 ? 'entry' : 'entries'} for project{' '}
        <code>{data.projectId}</code>.
      </p>
      <ol className="job-history-list" aria-label={listLabel}>
        {jobs.map((job) => (
          <JobHistoryCard
            detail={data.details.find((candidate) => candidate.jobId === job.id)}
            job={job}
            key={job.id}
          />
        ))}
      </ol>
    </>
  );
}

function JobHistoryCard({
  detail,
  job,
}: {
  readonly detail: AdminJobDetail | undefined;
  readonly job: AdminJobSummary;
}): React.ReactElement {
  const attempts = detail?.attempts ?? [];
  const leases = detail?.leases ?? [];

  return (
    <li className="job-history-card">
      <article aria-labelledby={`job-${job.id}`}>
        <div className="card-heading">
          <h3 id={`job-${job.id}`}><code>{job.id}</code></h3>
          <span className={`status-badge ${isFailureState(job.state) ? 'status-gated' : 'status-ready'}`}>
            {formatState(job.state)}
          </span>
        </div>
        <dl className="job-history-summary">
          <div><dt>Priority</dt><dd>{job.priority}</dd></div>
          <div><dt>Attempts</dt><dd>{job.attemptCount} of {job.maxAttempts}</dd></div>
          <div><dt>Ready</dt><dd><Timestamp value={job.readyAt} /></dd></div>
          <div><dt>Updated</dt><dd><Timestamp value={job.updatedAt} /></dd></div>
          <div><dt>Finished</dt><dd><Timestamp value={job.finishedAt} /></dd></div>
          <div><dt>Latest failure code</dt><dd>{job.latestFailureCode ?? 'None'}</dd></div>
        </dl>
        <JobAttemptHistory attempts={attempts} jobId={job.id} />
        <JobLeaseHistory leases={leases} jobId={job.id} />
      </article>
    </li>
  );
}

function JobAttemptHistory({
  attempts,
  jobId,
}: {
  readonly attempts: AdminJobDetail['attempts'];
  readonly jobId: string;
}): React.ReactElement {
  return (
    <section className="job-history-section" aria-labelledby={`job-${jobId}-attempts`}>
      <h4 id={`job-${jobId}-attempts`}>Attempts</h4>
      {attempts.length === 0 ? (
        <p className="empty-state">No attempts have been recorded.</p>
      ) : (
        <ol className="execution-history-list" aria-label={`Attempts for job ${jobId}`}>
          {attempts.map((attempt) => (
            <li key={attempt.id}>
              <div className="card-heading">
                <strong>Attempt {attempt.attemptNumber}</strong>
                <span>{formatState(attempt.state)}</span>
              </div>
              <dl className="job-history-summary">
                <div><dt>Attempt ID</dt><dd><code>{attempt.id}</code></dd></div>
                <div><dt>Agent</dt><dd>{attempt.agentId === null ? 'Unassigned' : <code>{attempt.agentId}</code>}</dd></div>
                <div><dt>Started</dt><dd><Timestamp value={attempt.startedAt} /></dd></div>
                <div><dt>Finished</dt><dd><Timestamp value={attempt.finishedAt} /></dd></div>
                <div><dt>Failure code</dt><dd>{attempt.failureCode ?? 'None'}</dd></div>
              </dl>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function JobLeaseHistory({
  leases,
  jobId,
}: {
  readonly leases: AdminJobDetail['leases'];
  readonly jobId: string;
}): React.ReactElement {
  return (
    <section className="job-history-section" aria-labelledby={`job-${jobId}-leases`}>
      <h4 id={`job-${jobId}-leases`}>Leases</h4>
      {leases.length === 0 ? (
        <p className="empty-state">No leases have been recorded.</p>
      ) : (
        <ol className="execution-history-list" aria-label={`Leases for job ${jobId}`}>
          {leases.map((lease) => (
            <li key={lease.id}>
              <div className="card-heading">
                <strong><code>{lease.id}</code></strong>
                <span>{formatState(lease.state)}</span>
              </div>
              <dl className="job-history-summary">
                <div><dt>Attempt ID</dt><dd><code>{lease.attemptId}</code></dd></div>
                <div><dt>Agent</dt><dd><code>{lease.agentId}</code></dd></div>
                <div><dt>Acquired</dt><dd><Timestamp value={lease.acquiredAt} /></dd></div>
                <div><dt>Expires</dt><dd><Timestamp value={lease.expiresAt} /></dd></div>
                <div><dt>Last heartbeat</dt><dd><Timestamp value={lease.lastHeartbeatAt} /></dd></div>
                <div><dt>Terminal transition</dt><dd><Timestamp value={lease.releasedAt ?? lease.expiredAt ?? lease.canceledAt} /></dd></div>
              </dl>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function Timestamp({ value }: { readonly value: string | null }): React.ReactElement {
  if (value === null) {
    return <>Not yet</>;
  }

  const date = new Date(value);

  return (
    <time dateTime={value}>
      {Number.isNaN(date.getTime()) ? value : date.toLocaleString('en-US', { timeZone: 'UTC' })}
    </time>
  );
}

function formatState(state: string): string {
  return state.replaceAll('_', ' ');
}

function isFailureState(state: string): boolean {
  return state === 'failed' || state === 'dead_lettered' || state === 'expired' || state === 'canceled';
}

function toJobViewsLoadState(
  query: ReturnType<typeof useQuery<AdminJobViewsResponse>>,
): AdminJobViewsLoadState {
  if (query.isPending) {
    return { status: 'loading' };
  }

  if (query.isError || query.data === undefined) {
    return { status: 'error' };
  }

  return { status: 'ready', data: query.data };
}

function AdminOpsDashboard(): React.ReactElement {
  const dashboard = useQuery(adminOpsDashboardQueryOptions);

  return (
    <section aria-label="Read-only ops dashboard">
      <h2>Read-only ops dashboard</h2>
      <p>Execution timeline uses persisted runtime events; raw payloads and logs stay hidden.</p>
      {dashboard.data === undefined ? (
        <p>Execution timeline will load from the admin ops dashboard API.</p>
      ) : (
        <>
          <p>
            {dashboard.data.health.totalEvents} retained events; {dashboard.data.health.failingEvents} failing events.
          </p>
          <ol aria-label="Execution timeline">
            {dashboard.data.timeline.map((item) => (
              <li key={item.cursor}>
                {item.occurredAt}: {item.type} — {item.status}
              </li>
            ))}
          </ol>
        </>
      )}
    </section>
  );
}

function CustomRoleEditor(): React.ReactElement {
  const [selectedRoleId, setSelectedRoleId] = useState('');
  const [status, setStatus] = useState('Custom roles have not been loaded yet.');

  async function handleCreateRole(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const payload = readRoleFormPayload(event.currentTarget);

    await submitRoleMutation('/admin/api/v1/iam/custom-roles', 'POST', payload, setStatus);
  }

  async function handleUpdateRole(form: HTMLFormElement | null): Promise<void> {
    if (form === null || selectedRoleId.trim().length === 0) {
      setStatus('Select a custom role before updating it.');
      return;
    }

    const payload = readRoleFormPayload(form);

    await submitRoleMutation(
      `/admin/api/v1/iam/custom-roles/${encodeURIComponent(selectedRoleId.trim())}`,
      'PATCH',
      {
        name: payload.name,
        permissions: payload.permissions,
      },
      setStatus,
    );
  }

  async function handleDisableRole(): Promise<void> {
    if (selectedRoleId.trim().length === 0) {
      setStatus('Select a custom role before disabling it.');
      return;
    }

    await submitRoleMutation(
      `/admin/api/v1/iam/custom-roles/${encodeURIComponent(selectedRoleId.trim())}`,
      'DELETE',
      undefined,
      setStatus,
    );
  }

  async function handleRefreshRoles(): Promise<void> {
    const response = await fetch('/admin/api/v1/iam/custom-roles');

    if (!response.ok) {
      setStatus(`Custom roles failed to load: ${response.status}`);
      return;
    }

    const body = (await response.json()) as { readonly customRoles?: readonly unknown[] };
    setStatus(`Loaded ${body.customRoles?.length ?? 0} custom roles.`);
  }

  return (
    <section className="surface-panel" aria-label="Custom role editor">
      <h2>Custom role editor</h2>
      <p>
        Create tenant-scoped permission containers. Users can grant only permissions
        they already hold; role changes are audited by the admin API.
      </p>
      <form aria-label="Create or update custom role" onSubmit={(event) => void handleCreateRole(event)}>
        <label>
          Role slug
          <input name="slug" type="text" autoComplete="off" required />
        </label>
        <label>
          Role name
          <input name="name" type="text" autoComplete="off" required />
        </label>
        <fieldset>
          <legend>Permissions</legend>
          {permissionCatalog.map((permission) => (
            <label key={permission}>
              <input name="permissions" type="checkbox" value={permission} />
              {permission}
            </label>
          ))}
        </fieldset>
        <button type="submit">Create role</button>
        <label>
          Selected role ID
          <input
            name="roleId"
            type="text"
            autoComplete="off"
            value={selectedRoleId}
            onChange={(event) => setSelectedRoleId(event.currentTarget.value)}
          />
        </label>
        <button
          type="button"
          onClick={(event) => void handleUpdateRole(event.currentTarget.form)}
        >
          Update selected role
        </button>
        <button type="button" onClick={() => void handleDisableRole()}>
          Disable selected role
        </button>
        <button type="button" onClick={() => void handleRefreshRoles()}>
          Refresh roles
        </button>
      </form>
      <p role="status">{status}</p>
    </section>
  );
}

interface RoleFormPayload {
  readonly slug: string;
  readonly name: string;
  readonly permissions: readonly string[];
}

function readRoleFormPayload(form: HTMLFormElement): RoleFormPayload {
  const formData = new FormData(form);

  return {
    slug: String(formData.get('slug') ?? ''),
    name: String(formData.get('name') ?? ''),
    permissions: formData.getAll('permissions').map(String),
  };
}

async function submitRoleMutation(
  url: string,
  method: 'POST' | 'PATCH' | 'DELETE',
  payload: unknown | undefined,
  setStatus: (status: string) => void,
): Promise<void> {
  const requestInit: RequestInit = {
    headers: {
      'content-type': 'application/json',
      'x-csrf-token': readCookieValue('helix_csrf') ?? '',
    },
    method,
  };

  if (payload !== undefined) {
    requestInit.body = JSON.stringify(payload);
  }

  const response = await fetch(url, requestInit);

  if (!response.ok) {
    setStatus(`Custom role mutation failed: ${response.status}`);
    return;
  }

  setStatus('Custom role mutation saved.');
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

export type AdminRouter = ReturnType<typeof createAdminRouter>;

declare module '@tanstack/react-router' {
  interface Register {
    router: AdminRouter;
  }
}
