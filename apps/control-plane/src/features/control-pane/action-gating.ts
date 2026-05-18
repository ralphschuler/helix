import type { ControlPaneAction } from './registry.js';

export type ControlPaneActionGateReason =
  | 'invalid_csrf_token'
  | 'wrong_audience'
  | 'action_disabled'
  | 'missing_permission'
  | 'not_ready'
  | 'dangerous_action_not_audit_ready';

export type ControlPaneActionGateResult =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reason: ControlPaneActionGateReason;
      readonly blockerReason?: string;
      readonly missingPermissions?: readonly string[];
    };

export interface GateControlPaneActionInput {
  readonly action: ControlPaneAction;
  readonly audience: 'customer' | 'admin';
  readonly actorPermissions: readonly string[];
  readonly csrfValid: boolean;
}

export function gateControlPaneAction(input: GateControlPaneActionInput): ControlPaneActionGateResult {
  if (!input.csrfValid) {
    return { allowed: false, reason: 'invalid_csrf_token' };
  }

  if (input.action.audience !== input.audience && input.action.audience !== 'both') {
    return { allowed: false, reason: 'wrong_audience' };
  }

  if (!input.action.enabled) {
    return disabledResult(input.action, 'action_disabled');
  }

  if (input.action.readiness !== 'ready') {
    return disabledResult(input.action, 'not_ready');
  }

  if (input.action.risk === 'dangerous') {
    return disabledResult(input.action, 'dangerous_action_not_audit_ready');
  }

  const missingPermissions = input.action.requiredPermissions.filter(
    (permission) => !input.actorPermissions.includes(permission),
  );

  if (missingPermissions.length > 0) {
    return { allowed: false, reason: 'missing_permission', missingPermissions };
  }

  return { allowed: true };
}

function disabledResult(
  action: ControlPaneAction,
  reason: Exclude<ControlPaneActionGateReason, 'invalid_csrf_token' | 'wrong_audience' | 'missing_permission'>,
): ControlPaneActionGateResult {
  return {
    allowed: false,
    reason,
    ...(action.blockerReason === undefined ? {} : { blockerReason: action.blockerReason }),
  };
}
