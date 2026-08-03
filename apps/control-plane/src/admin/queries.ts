import { queryOptions } from '@tanstack/react-query';
import type { AttemptState, JobState, LeaseState } from '@helix/contracts';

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

export interface AdminJobSummary {
  readonly id: string;
  readonly state: JobState;
  readonly priority: number;
  readonly maxAttempts: number;
  readonly attemptCount: number;
  readonly readyAt: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly finishedAt: string | null;
  readonly latestFailureCode: string | null;
  readonly latestFailureMessage: null;
}

export interface AdminDeadLetterJobSummary extends AdminJobSummary {
  readonly state: 'dead_lettered';
}

export interface AdminJobAttemptSummary {
  readonly id: string;
  readonly jobId: string;
  readonly attemptNumber: number;
  readonly state: AttemptState;
  readonly agentId: string | null;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly failureCode: string | null;
  readonly failureMessage: null;
}

export interface AdminJobLeaseSummary {
  readonly id: string;
  readonly jobId: string;
  readonly attemptId: string;
  readonly agentId: string;
  readonly state: LeaseState;
  readonly acquiredAt: string;
  readonly expiresAt: string;
  readonly lastHeartbeatAt: string;
  readonly releasedAt: string | null;
  readonly expiredAt: string | null;
  readonly canceledAt: string | null;
}

export interface AdminJobDetail {
  readonly jobId: string;
  readonly attempts: readonly AdminJobAttemptSummary[];
  readonly leases: readonly AdminJobLeaseSummary[];
}

export interface AdminJobViewsResponse {
  readonly audience: 'admin';
  readonly tenantId: string;
  readonly projectId: string;
  readonly mode: 'read_only';
  readonly jobs: readonly AdminJobSummary[];
  readonly dlq: readonly AdminDeadLetterJobSummary[];
  readonly details: readonly AdminJobDetail[];
  readonly mutations: readonly [];
  readonly rawDataPolicy: 'Raw payloads and logs are hidden by default.';
}

export class AdminJobViewsRequestError extends Error {
  constructor(readonly status: number) {
    super(`Admin job views failed to load: ${status}`);
    this.name = 'AdminJobViewsRequestError';
  }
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
  return adminSections.find((section) => section.id === id);
}

export function findAdminSectionByPath(path: string): AdminSection | undefined {
  return adminSections.find((section) => section.path === path);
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

export async function fetchAdminJobViews(
  fetcher: typeof fetch = globalThis.fetch,
): Promise<AdminJobViewsResponse> {
  const response = await fetcher('/admin/api/v1/job-views', {
    credentials: 'same-origin',
    headers: { accept: 'application/json' },
  });

  if (!response.ok) {
    throw new AdminJobViewsRequestError(response.status);
  }

  return (await response.json()) as AdminJobViewsResponse;
}

export const adminJobViewsQueryOptions = queryOptions({
  queryKey: ['admin', 'job-views'] as const,
  queryFn: () => fetchAdminJobViews(),
  staleTime: 15_000,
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
