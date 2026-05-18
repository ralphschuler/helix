import { queryOptions } from '@tanstack/react-query';

import { listControlPaneSections } from '../features/control-pane/registry.js';

export interface CustomerWorkspaceFeature {
  readonly id: string;
  readonly label: string;
  readonly path: string;
  readonly summary: string;
  readonly status: 'ready' | 'planned';
  readonly blockerReason?: string;
}

export interface CustomerWorkspaceIdentity {
  readonly tenantId: string;
  readonly projectId: string;
}

export interface CustomerWorkspaceOverview {
  readonly heading: 'Helix Control Plane';
  readonly routeStatus: 'Customer workspace ready';
  readonly workspace: '@helix/control-plane';
  readonly tenantId: string;
  readonly projectId: string;
  readonly rawDataPolicy: 'Raw payloads and logs are hidden by default.';
  readonly features: readonly CustomerWorkspaceFeature[];
}

export const customerWorkspaceFeatures: readonly CustomerWorkspaceFeature[] = listControlPaneSections('customer')
  .filter((section) => section.id !== 'customer-overview')
  .map((section) => ({
    id: section.id,
    label: section.label,
    path: section.path,
    summary: section.summary,
    status: section.readiness === 'ready' ? 'ready' : 'planned',
    ...(section.blockerReason === undefined ? {} : { blockerReason: section.blockerReason }),
  }));

export function createCustomerWorkspaceOverview(identity: CustomerWorkspaceIdentity): CustomerWorkspaceOverview {
  return {
    heading: 'Helix Control Plane',
    routeStatus: 'Customer workspace ready',
    workspace: '@helix/control-plane',
    tenantId: identity.tenantId,
    projectId: identity.projectId,
    rawDataPolicy: 'Raw payloads and logs are hidden by default.',
    features: customerWorkspaceFeatures,
  };
}

export function customerWorkspaceOverviewQueryOptions(identity: CustomerWorkspaceIdentity) {
  return queryOptions({
    queryKey: ['customer', 'workspace', 'overview'] as const,
    queryFn: async (): Promise<CustomerWorkspaceOverview> =>
      createCustomerWorkspaceOverview(identity),
  });
}
