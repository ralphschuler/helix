import {
  Outlet,
  createMemoryHistory,
  createRootRouteWithContext,
  createRoute,
  createRouter,
} from '@tanstack/react-router';
import type { QueryClient } from '@tanstack/react-query';

import { LogoutControl } from '../ui/LogoutControl.js';
import { AgentCredentialManager, ProjectApiKeyManager } from './MachineCredentials.js';
import {
  customerWorkspaceOverviewQueryOptions,
  type CustomerWorkspaceIdentity,
  type CustomerWorkspaceFeature,
  type CustomerWorkspaceOverview,
} from './queries.js';

interface CustomerRouterContext {
  readonly identity: CustomerWorkspaceIdentity;
  readonly queryClient: QueryClient;
}

const rootRoute = createRootRouteWithContext<CustomerRouterContext>()({
  component: CustomerRoute,
});

const customerRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  loader: async ({ context }): Promise<CustomerWorkspaceOverview> =>
    context.queryClient.ensureQueryData(customerWorkspaceOverviewQueryOptions(context.identity)),
  component: CustomerWorkspaceRoute,
});

interface CustomerSectionRouteData {
  readonly overview: CustomerWorkspaceOverview;
  readonly feature: CustomerWorkspaceFeature;
}

const customerSectionRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/$sectionId',
  loader: async ({ context, params }): Promise<CustomerSectionRouteData> => {
    const overview = await context.queryClient.ensureQueryData(
      customerWorkspaceOverviewQueryOptions(context.identity),
    );
    const routePath = `/${params.sectionId}`;
    const feature = overview.features.find((candidate) => candidate.path === routePath);

    if (feature === undefined) {
      throw new Error(`Unknown customer section: ${routePath}`);
    }

    return { feature, overview };
  },
  component: CustomerSectionRoute,
});

const routeTree = rootRoute.addChildren([customerRoute, customerSectionRoute]);

export function createCustomerRouter(input: {
  readonly identity: CustomerWorkspaceIdentity;
  readonly queryClient: QueryClient;
  readonly url: string;
}) {
  return createRouter({
    routeTree,
    context: {
      identity: input.identity,
      queryClient: input.queryClient,
    },
    history: createMemoryHistory({ initialEntries: [input.url] }),
    defaultPreload: 'intent',
  });
}

function CustomerRoute(): React.ReactElement {
  return <Outlet />;
}

function CustomerWorkspaceRoute(): React.ReactElement {
  const overview = customerRoute.useLoaderData();

  return <CustomerShell overview={overview} />;
}

function CustomerSectionRoute(): React.ReactElement {
  const { feature, overview } = customerSectionRoute.useLoaderData();

  return <CustomerShell overview={overview} activeFeature={feature} />;
}

function CustomerShell({
  activeFeature,
  overview,
}: {
  readonly activeFeature?: CustomerWorkspaceFeature;
  readonly overview: CustomerWorkspaceOverview;
}): React.ReactElement {
  return (
    <main className="helix-shell" data-testid="customer-shell" aria-label="Helix customer workspace">
      <header className="shell-header">
        <div>
          <p className="eyebrow">{overview.workspace}</p>
          <p className="shell-status">{overview.routeStatus}</p>
        </div>
        <LogoutControl />
      </header>
      <nav className="section-navigation" aria-label="Customer workspace sections">
        <a href="/" aria-current={activeFeature === undefined ? 'page' : undefined}>
          Overview
        </a>
        {overview.features.map((feature) => (
          <a
            key={feature.id}
            href={feature.path}
            aria-current={feature.id === activeFeature?.id ? 'page' : undefined}
          >
            {feature.label}
          </a>
        ))}
      </nav>
      {activeFeature === undefined ? (
        <CustomerOverviewPage overview={overview} />
      ) : (
        <CustomerFeaturePage feature={activeFeature} overview={overview} />
      )}
    </main>
  );
}

function CustomerOverviewPage({
  overview,
}: {
  readonly overview: CustomerWorkspaceOverview;
}): React.ReactElement {
  return (
    <div className="page-stack">
      <section className="hero-panel">
        <p className="eyebrow">Customer workspace</p>
        <h1 data-testid="customer-page-heading">{overview.heading}</h1>
        <p>Tenant/project scoped, read-only visibility for customer-owned resources.</p>
      </section>
      <section className="surface-panel" aria-labelledby="customer-context">
        <h2 id="customer-context">Current tenant/project</h2>
        <dl className="context-grid">
          <div>
            <dt>Tenant</dt>
            <dd>{overview.tenantId}</dd>
          </div>
          <div>
            <dt>Project</dt>
            <dd>{overview.projectId}</dd>
          </div>
        </dl>
      </section>
      <section className="surface-panel" aria-labelledby="customer-feature-map">
        <h2 id="customer-feature-map">Customer workspace</h2>
        <ul className="card-grid">
          {overview.features.map((feature) => (
            <li className="feature-card" key={feature.id}>
              <div className="card-heading">
                <a href={feature.path}>{feature.label}</a>
                <StatusBadge gated={!feature.enabled} status={feature.status} />
              </div>
              <p>{feature.summary}</p>
              {feature.blockerReason === undefined ? null : <p>{feature.blockerReason}</p>}
            </li>
          ))}
        </ul>
      </section>
      <DataSafetyPanel rawDataPolicy={overview.rawDataPolicy} />
    </div>
  );
}

function CustomerFeaturePage({
  feature,
  overview,
}: {
  readonly feature: CustomerWorkspaceFeature;
  readonly overview: CustomerWorkspaceOverview;
}): React.ReactElement {
  const gated = !feature.enabled || feature.status !== 'ready';
  const hasCredentialMutations = feature.id === 'api-keys' || feature.id === 'processors';

  return (
    <div className="page-stack" data-testid="customer-section-page">
      <section className="hero-panel">
        <div className="card-heading">
          <p className="eyebrow">{feature.featureDomain}</p>
          <StatusBadge gated={gated} status={feature.status} />
        </div>
        <h1 data-testid="customer-page-heading">{feature.label}</h1>
        <p>{feature.summary}</p>
        <p role="status">
          {gated
            ? 'This feature is gated. Its status is visible, but changes cannot be submitted.'
            : hasCredentialMutations
              ? 'Credential management is ready. New secrets are shown only once.'
              : 'Read-only view ready. No mutations are submitted from this page.'}
        </p>
        {feature.blockerReason === undefined ? null : (
          <p className="gate-reason">{feature.blockerReason}</p>
        )}
      </section>
      <section className="surface-panel" aria-labelledby="feature-access">
        <h2 id="feature-access">Access and scope</h2>
        <dl className="context-grid">
          <div>
            <dt>Tenant</dt>
            <dd>{overview.tenantId}</dd>
          </div>
          <div>
            <dt>Project</dt>
            <dd>{overview.projectId}</dd>
          </div>
          <div>
            <dt>Required permissions</dt>
            <dd>{feature.requiredPermissions.join(', ') || 'None'}</dd>
          </div>
          <div>
            <dt>Raw data policy</dt>
            <dd>{formatRawDataPolicy(feature.rawDataPolicy)}</dd>
          </div>
        </dl>
      </section>
      {feature.id === 'api-keys' ? <ProjectApiKeyManager /> : null}
      {feature.id === 'processors' ? <AgentCredentialManager /> : null}
      <section className="surface-panel" aria-labelledby="feature-capabilities">
        <h2 id="feature-capabilities">Capabilities</h2>
        <p>
          {hasCredentialMutations
            ? 'Available credential actions are permissioned and written to the security audit trail.'
            : 'Registry capabilities are listed for visibility only; this route is read-only.'}
        </p>
        <ul className="capability-list">
          {feature.actions.map((action) => (
            <li key={action.id}>
              <div className="card-heading">
                <strong>{action.label}</strong>
                <StatusBadge gated={!action.enabled} status={action.readiness} />
              </div>
              <p>Requires: {action.requiredPermissions.join(', ') || 'None'}</p>
              {action.blockerReason === undefined ? null : (
                <p className="gate-reason">{action.blockerReason}</p>
              )}
            </li>
          ))}
        </ul>
      </section>
      <DataSafetyPanel rawDataPolicy={overview.rawDataPolicy} />
    </div>
  );
}

function StatusBadge({
  gated,
  status,
}: {
  readonly gated: boolean;
  readonly status: string;
}): React.ReactElement {
  return (
    <span className={gated ? 'status-badge status-gated' : 'status-badge status-ready'}>
      {gated ? 'gated' : status}
    </span>
  );
}

function DataSafetyPanel({
  rawDataPolicy,
}: {
  readonly rawDataPolicy: CustomerWorkspaceOverview['rawDataPolicy'];
}): React.ReactElement {
  return (
    <section className="surface-panel" aria-labelledby="customer-data-safety">
      <h2 id="customer-data-safety">Data safety</h2>
      <p>{rawDataPolicy}</p>
      <p>Admin/operator controls remain behind /admin.</p>
    </section>
  );
}

function formatRawDataPolicy(policy: CustomerWorkspaceFeature['rawDataPolicy']): string {
  switch (policy) {
    case 'hidden-by-default':
      return 'Hidden by default';
    case 'redacted':
      return 'Redacted';
    case 'not-applicable':
      return 'Not applicable';
  }
}

export type CustomerRouter = ReturnType<typeof createCustomerRouter>;
