import { queryOptions } from '@tanstack/react-query';

import {
  listControlPaneSections,
  type ControlPaneRawDataPolicy,
  type ControlPaneReadiness,
  type ControlPaneRisk,
} from '../features/control-pane/registry.js';

export interface CustomerWorkspaceFeatureAction {
  readonly id: string;
  readonly label: string;
  readonly requiredPermissions: readonly string[];
  readonly risk: ControlPaneRisk;
  readonly readiness: ControlPaneReadiness;
  readonly enabled: boolean;
  readonly blockerReason?: string;
}

export interface CustomerWorkspaceFeature {
  readonly id: string;
  readonly label: string;
  readonly path: string;
  readonly summary: string;
  readonly featureDomain: string;
  readonly requiredPermissions: readonly string[];
  readonly status: ControlPaneReadiness;
  readonly risk: ControlPaneRisk;
  readonly rawDataPolicy: ControlPaneRawDataPolicy;
  readonly enabled: boolean;
  readonly blockerReason?: string;
  readonly actions: readonly CustomerWorkspaceFeatureAction[];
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
    featureDomain: section.featureDomain,
    requiredPermissions: section.requiredPermissions,
    status: section.readiness,
    risk: section.risk,
    rawDataPolicy: section.rawDataPolicy,
    enabled: section.enabled,
    ...(section.blockerReason === undefined ? {} : { blockerReason: section.blockerReason }),
    actions: section.actions
      .filter((action) => action.audience === 'customer' || action.audience === 'both')
      .map((action) => ({
        id: action.id,
        label: action.label,
        requiredPermissions: action.requiredPermissions,
        risk: action.risk,
        readiness: action.readiness,
        enabled: action.enabled,
        ...(action.blockerReason === undefined
          ? {}
          : { blockerReason: action.blockerReason }),
      })),
  }));

export function findCustomerWorkspaceFeatureByPath(
  path: string,
): CustomerWorkspaceFeature | undefined {
  return customerWorkspaceFeatures.find((feature) => feature.path === path);
}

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
