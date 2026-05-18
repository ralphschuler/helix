import type { BrowserAuthContext } from '../auth/browser-auth.js';
import { gateControlPaneAction } from './action-gating.js';
import {
  listControlPaneSections,
  type ControlPaneAction,
  type ControlPaneAudience,
  type ControlPaneSection,
} from './registry.js';

export interface ControlPaneOverviewActionResponse {
  readonly id: string;
  readonly label: string;
  readonly audience: ControlPaneAudience;
  readonly requiredPermissions: readonly string[];
  readonly risk: string;
  readonly readiness: string;
  readonly enabled: boolean;
  readonly blockerReason?: string;
  readonly gateReason?: string;
  readonly missingPermissions?: readonly string[];
}

export interface ControlPaneOverviewSectionResponse {
  readonly id: string;
  readonly label: string;
  readonly path: string;
  readonly audience: ControlPaneAudience;
  readonly summary: string;
  readonly featureDomain: string;
  readonly requiredPermissions: readonly string[];
  readonly readiness: string;
  readonly risk: string;
  readonly rawDataPolicy: string;
  readonly enabled: boolean;
  readonly blockerReason?: string;
  readonly actions: readonly ControlPaneOverviewActionResponse[];
}

export interface ControlPaneOverviewResponse {
  readonly audience: 'customer' | 'admin';
  readonly tenantId: string;
  readonly projectId?: string;
  readonly sections: readonly ControlPaneOverviewSectionResponse[];
}

export function buildCustomerControlPaneOverview(
  auth: BrowserAuthContext,
): ControlPaneOverviewResponse {
  return {
    audience: 'customer',
    tenantId: auth.tenantId,
    projectId: auth.projectId,
    sections: listControlPaneSections('customer').map((section) => toOverviewSection(section, 'customer', auth)),
  };
}

export function buildAdminControlPaneOverview(
  auth: BrowserAuthContext,
): ControlPaneOverviewResponse {
  return {
    audience: 'admin',
    tenantId: auth.tenantId,
    sections: listControlPaneSections('admin').map((section) => toOverviewSection(section, 'admin', auth)),
  };
}

function toOverviewSection(
  section: ControlPaneSection,
  audience: 'customer' | 'admin',
  auth: BrowserAuthContext,
): ControlPaneOverviewSectionResponse {
  return {
    id: section.id,
    label: section.label,
    path: section.path,
    audience: section.audience,
    summary: section.summary,
    featureDomain: section.featureDomain,
    requiredPermissions: section.requiredPermissions,
    readiness: section.readiness,
    risk: section.risk,
    rawDataPolicy: section.rawDataPolicy,
    enabled: section.enabled,
    ...(section.blockerReason === undefined ? {} : { blockerReason: section.blockerReason }),
    actions: section.actions
      .filter((action) => action.audience === audience || action.audience === 'both')
      .map((action) => toOverviewAction(action, audience, auth)),
  };
}

function toOverviewAction(
  action: ControlPaneAction,
  audience: 'customer' | 'admin',
  auth: BrowserAuthContext,
): ControlPaneOverviewActionResponse {
  const gate = gateControlPaneAction({
    action,
    actorPermissions: auth.permissions,
    audience,
    csrfValid: true,
  });

  return {
    id: action.id,
    label: action.label,
    audience: action.audience,
    requiredPermissions: action.requiredPermissions,
    risk: action.risk,
    readiness: action.readiness,
    enabled: gate.allowed,
    ...(action.blockerReason === undefined ? {} : { blockerReason: action.blockerReason }),
    ...(gate.allowed ? {} : { gateReason: gate.reason }),
    ...(!gate.allowed && gate.missingPermissions !== undefined
      ? { missingPermissions: gate.missingPermissions }
      : {}),
  };
}
