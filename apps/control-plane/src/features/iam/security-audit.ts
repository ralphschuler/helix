import type { Kysely } from 'kysely';
import type { AuthPrincipal } from '@helix/contracts';

import type { HelixDatabase } from '../../db/schema.js';

export interface SecurityAuditEvent {
  readonly id: string;
  readonly tenantId: string;
  readonly projectId: string | null;
  readonly actor: AuthPrincipal;
  readonly action: string;
  readonly resourceType: string;
  readonly resourceId: string | null;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly occurredAt: Date;
}

export interface SecurityAuditSink {
  record(event: SecurityAuditEvent): Promise<void>;
}

export class KyselySecurityAuditSink implements SecurityAuditSink {
  constructor(private readonly db: Kysely<HelixDatabase>) {}

  async record(event: SecurityAuditEvent): Promise<void> {
    await insertSecurityAuditEvent(this.db, event);
  }
}

export async function insertSecurityAuditEvent(
  db: Kysely<HelixDatabase>,
  event: SecurityAuditEvent,
): Promise<void> {
  await db
    .insertInto('audit_events')
    .values({
      id: event.id,
      tenant_id: event.tenantId,
      project_id: event.projectId,
      actor_type: event.actor.type,
      actor_id: event.actor.id,
      action: event.action,
      resource_type: event.resourceType,
      resource_id: event.resourceId,
      metadata_json: cloneJsonObject(event.metadata),
      occurred_at: event.occurredAt,
    })
    .execute();
}

function cloneJsonObject(value: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}
