import { describe, expect, it } from 'vitest';

import { gateControlPaneAction } from './action-gating.js';
import { listControlPaneActions, type ControlPaneAction } from './registry.js';

const createJobAction = getAction('customer', 'create-job');
const replayWorkflowAction = getAction('admin', 'replay-workflow');
const viewAdminOverviewAction = getAction('admin', 'view-overview');

describe('control pane action gating', () => {
  it('allows ready safe actions when CSRF, audience, and permissions match', () => {
    const gate = gateControlPaneAction({
      action: createJobAction,
      actorPermissions: ['project:read', 'project:write'],
      audience: 'customer',
      csrfValid: true,
    });

    expect(gate).toEqual({ allowed: true });
  });

  it('rejects missing CSRF before browser mutations run', () => {
    const gate = gateControlPaneAction({
      action: createJobAction,
      actorPermissions: ['project:write'],
      audience: 'customer',
      csrfValid: false,
    });

    expect(gate).toEqual({ allowed: false, reason: 'invalid_csrf_token' });
  });

  it('rejects missing action permissions with a stable reason', () => {
    const gate = gateControlPaneAction({
      action: createJobAction,
      actorPermissions: ['project:read'],
      audience: 'customer',
      csrfValid: true,
    });

    expect(gate).toEqual({ allowed: false, reason: 'missing_permission', missingPermissions: ['project:write'] });
  });

  it('rejects wrong audience actions', () => {
    const gate = gateControlPaneAction({
      action: viewAdminOverviewAction,
      actorPermissions: ['admin:read'],
      audience: 'customer',
      csrfValid: true,
    });

    expect(gate).toEqual({ allowed: false, reason: 'wrong_audience' });
  });

  it('rejects disabled dangerous actions with registry blocker reasons', () => {
    const gate = gateControlPaneAction({
      action: replayWorkflowAction,
      actorPermissions: ['admin:read'],
      audience: 'admin',
      csrfValid: true,
    });

    expect(gate).toEqual({
      allowed: false,
      reason: 'action_disabled',
      blockerReason: 'Disabled until replay compatibility and side-effect policies are enforced.',
    });
  });
});

function getAction(audience: 'customer' | 'admin', id: string): ControlPaneAction {
  const action = listControlPaneActions(audience).find((candidate) => candidate.id === id);

  if (action === undefined) {
    throw new Error(`Missing control pane action fixture: ${id}`);
  }

  return action;
}
