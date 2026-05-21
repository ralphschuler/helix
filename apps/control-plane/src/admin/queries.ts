import { queryOptions } from '@tanstack/react-query';

import { listControlPaneActions, listControlPaneSections } from '../features/control-pane/registry.js';

export interface AdminSection {
  readonly id: string;
  readonly path: string;
  readonly label: string;
  readonly heading: string;
  readonly summary: string;
}

export interface AdminDisabledControl {
  readonly id: string;
  readonly label: string;
  readonly reason: string;
}

export interface AdminOpsTimelineItem {
  readonly sequence: number;
  readonly eventId: string;
  readonly type: string;
  readonly status: string;
  readonly jobId: string | null;
  readonly workflowId: string | null;
  readonly runId: string | null;
  readonly stepId: string | null;
  readonly occurredAt: string;
  readonly recordedAt: string;
  readonly cursor: string;
}

export interface AdminOpsDashboard {
  readonly audience: 'admin';
  readonly tenantId: string;
  readonly projectId: string;
  readonly mode: 'read_only';
  readonly health: {
    readonly totalEvents: number;
    readonly failingEvents: number;
  };
  readonly timeline: readonly AdminOpsTimelineItem[];
  readonly nextCursor: string | null;
  readonly rawDataPolicy: 'Raw payloads and logs are hidden by default.';
}

export interface AdminOverview {
  readonly heading: 'Helix Admin';
  readonly routeStatus: 'Protected-ready admin route';
  readonly workspace: '@helix/control-plane';
  readonly sections: readonly AdminSection[];
  readonly disabledControls: readonly AdminDisabledControl[];
  readonly rawDataPolicy: 'Raw payloads and logs are hidden by default.';
}

export const adminSections: readonly AdminSection[] = listControlPaneSections('admin').map((section) => ({
  id: section.id,
  path: section.path,
  label: section.label,
  heading: section.label === 'Overview' ? 'Helix Admin' : section.label,
  summary: section.summary,
}));

export const adminDisabledControls: readonly AdminDisabledControl[] = listControlPaneActions('admin')
  .filter((action) => !action.enabled)
  .map((action) => ({
    id: action.id,
    label: action.label,
    reason: action.blockerReason ?? 'Disabled until backend support is complete.',
  }));

export function findAdminSectionById(id: string): AdminSection | undefined {
  return adminSections.find(
    (section) => section.id === id || section.path === `/admin/${id}`,
  );
}

export const adminOpsDashboardQueryOptions = queryOptions({
  queryKey: ['admin', 'ops-dashboard'] as const,
  queryFn: async (): Promise<AdminOpsDashboard> => {
    const response = await fetch('/admin/api/v1/ops-dashboard');

    if (!response.ok) {
      throw new Error(`Admin ops dashboard failed to load: ${response.status}`);
    }

    return (await response.json()) as AdminOpsDashboard;
  },
});

export const adminOverviewQueryOptions = queryOptions({
  queryKey: ['admin', 'overview'] as const,
  queryFn: async (): Promise<AdminOverview> => ({
    heading: 'Helix Admin',
    routeStatus: 'Protected-ready admin route',
    workspace: '@helix/control-plane',
    sections: adminSections,
    disabledControls: adminDisabledControls,
    rawDataPolicy: 'Raw payloads and logs are hidden by default.',
  }),
});
