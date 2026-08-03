import { Buffer } from 'node:buffer';

import { sql, type Kysely, type Selectable } from 'kysely';

import type { HelixDatabase } from '../../db/schema.js';
import type { RuntimeEventRecord } from './transactional-outbox.js';

export interface RuntimeEventCursorPayload {
  readonly sequence: number;
}

export interface RuntimeEventStoreRow {
  readonly sequence: number;
  readonly tenantId: string;
  readonly projectId: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly eventVersion: number;
  readonly orderingKey: string;
  readonly payload: Record<string, unknown>;
  readonly occurredAt: Date;
  readonly recordedAt: Date;
  readonly projectedAt: Date;
  readonly retainedUntil: Date | null;
  readonly cursor: string;
}

export interface RuntimeEventStoreListInput {
  readonly tenantId: string;
  readonly projectId: string;
  readonly eventDomain?: 'job' | undefined;
  readonly workflowId?: string | undefined;
  readonly metadata?: Readonly<Record<string, string>> | undefined;
  readonly after?: string | null;
  readonly limit: number;
}

export interface RuntimeEventStoreListResult {
  readonly events: RuntimeEventStoreRow[];
  readonly nextCursor: string | null;
}

export interface RuntimeEventStoreProjection {
  project(event: RuntimeEventRecord): Promise<RuntimeEventStoreRow>;
  list(input: RuntimeEventStoreListInput): Promise<RuntimeEventStoreListResult>;
}

export class RuntimeEventCursorExpiredError extends Error {
  constructor() {
    super('Runtime event cursor expired.');
  }
}

export interface RuntimeEventStoreProjectionOptions {
  readonly now?: () => Date;
  readonly retainForDays?: number;
}

export interface RuntimeEventJobMetadataLookupInput {
  readonly tenantId: string;
  readonly projectId: string;
  readonly jobId: string;
}

export type RuntimeEventJobMetadataLookup = (
  input: RuntimeEventJobMetadataLookupInput,
) => Promise<Readonly<Record<string, unknown>> | null>;

export interface InMemoryRuntimeEventStoreProjectionOptions
  extends RuntimeEventStoreProjectionOptions {
  readonly lookupJobMetadata?: RuntimeEventJobMetadataLookup;
}

const cursorPrefix = 'hes_';
const msPerDay = 24 * 60 * 60 * 1000;

export function encodeRuntimeEventCursor(payload: RuntimeEventCursorPayload): string {
  if (!Number.isInteger(payload.sequence) || payload.sequence < 1) {
    throw new Error('Runtime event cursor sequence must be a positive integer.');
  }

  return `${cursorPrefix}${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}`;
}

export function decodeRuntimeEventCursor(cursor: string): RuntimeEventCursorPayload {
  try {
    if (!cursor.startsWith(cursorPrefix)) {
      throw new Error('missing prefix');
    }

    const decoded = JSON.parse(Buffer.from(cursor.slice(cursorPrefix.length), 'base64url').toString('utf8')) as unknown;

    if (decoded === null || typeof decoded !== 'object' || Array.isArray(decoded)) {
      throw new Error('not an object');
    }

    const sequence = (decoded as { readonly sequence?: unknown }).sequence;

    if (typeof sequence !== 'number' || !Number.isInteger(sequence) || sequence < 1) {
      throw new Error('invalid sequence');
    }

    return { sequence };
  } catch {
    throw new Error('Invalid runtime event cursor.');
  }
}

export class InMemoryRuntimeEventStoreProjection implements RuntimeEventStoreProjection {
  private readonly now: () => Date;
  private readonly retainForDays: number | null;
  private readonly lookupJobMetadata: RuntimeEventJobMetadataLookup | undefined;
  private readonly rows: RuntimeEventStoreRow[] = [];
  private nextSequence = 1;

  constructor(options: InMemoryRuntimeEventStoreProjectionOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.retainForDays = options.retainForDays ?? null;
    this.lookupJobMetadata = options.lookupJobMetadata;
  }

  async project(event: RuntimeEventRecord): Promise<RuntimeEventStoreRow> {
    const existing = this.rows.find(
      (row) => row.tenantId === event.tenantId && row.projectId === event.projectId && row.eventId === event.id,
    );

    if (existing !== undefined) {
      return cloneRow(existing);
    }

    const sequence = this.nextSequence;
    this.nextSequence += 1;
    const row: RuntimeEventStoreRow = {
      sequence,
      tenantId: event.tenantId,
      projectId: event.projectId,
      eventId: event.id,
      eventType: event.eventType,
      eventVersion: event.eventVersion,
      orderingKey: event.orderingKey,
      payload: cloneJsonObject(event.payload),
      occurredAt: new Date(event.occurredAt),
      recordedAt: new Date(event.recordedAt),
      projectedAt: this.now(),
      retainedUntil: this.retainedUntil(event.occurredAt),
      cursor: encodeRuntimeEventCursor({ sequence }),
    };

    this.rows.push(row);
    return cloneRow(row);
  }

  async list(input: RuntimeEventStoreListInput): Promise<RuntimeEventStoreListResult> {
    if (!Number.isInteger(input.limit) || input.limit < 1) {
      throw new Error('Runtime event list limit must be a positive integer.');
    }

    const afterSequence = input.after === undefined || input.after === null
      ? 0
      : decodeRuntimeEventCursor(input.after).sequence;

    if (afterSequence > 0) {
      const cursorRow = this.rows.find(
        (row) => row.tenantId === input.tenantId && row.projectId === input.projectId && row.sequence === afterSequence,
      );

      if (cursorRow !== undefined && isExpired(cursorRow, this.now())) {
        throw new RuntimeEventCursorExpiredError();
      }
    }

    const candidates = this.rows
      .filter(
        (row) =>
          row.tenantId === input.tenantId &&
          row.projectId === input.projectId &&
          matchesEventDomain(row, input.eventDomain) &&
          !isExpired(row, this.now()) &&
          row.sequence > afterSequence,
      )
      .sort((left, right) => left.sequence - right.sequence);
    const events: RuntimeEventStoreRow[] = [];
    let hasMore = false;

    for (const row of candidates) {
      if (!(await matchesFilters(row, input, this.lookupJobMetadata))) {
        continue;
      }

      if (events.length === input.limit) {
        hasMore = true;
        break;
      }

      events.push(cloneRow(row));
    }

    const last = events.at(-1);

    return { events, nextCursor: hasMore && last !== undefined ? last.cursor : null };
  }

  private retainedUntil(occurredAt: Date): Date | null {
    return this.retainForDays === null ? null : new Date(occurredAt.getTime() + this.retainForDays * msPerDay);
  }
}

export class KyselyRuntimeEventStoreProjection implements RuntimeEventStoreProjection {
  private readonly now: () => Date;
  private readonly retainForDays: number | null;

  constructor(
    private readonly db: Kysely<HelixDatabase>,
    options: RuntimeEventStoreProjectionOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.retainForDays = options.retainForDays ?? null;
  }

  async project(event: RuntimeEventRecord): Promise<RuntimeEventStoreRow> {
    const projectedAt = this.now();
    const retainedUntil = this.retainedUntil(event.occurredAt);
    const inserted = await this.db
      .insertInto('runtime_events')
      .values({
        id: event.id,
        tenant_id: event.tenantId,
        project_id: event.projectId,
        event_type: event.eventType,
        event_version: event.eventVersion,
        ordering_key: event.orderingKey,
        payload_json: cloneJsonObject(event.payload),
        occurred_at: event.occurredAt,
        recorded_at: event.recordedAt,
        projected_at: projectedAt,
        retained_until: retainedUntil,
      })
      .onConflict((conflict) => conflict.column('id').doNothing())
      .returningAll()
      .executeTakeFirst();

    if (inserted !== undefined) {
      return toRuntimeEventStoreRow(inserted);
    }

    let existing = await this.db
      .selectFrom('runtime_events')
      .selectAll()
      .where('tenant_id', '=', event.tenantId)
      .where('project_id', '=', event.projectId)
      .where('id', '=', event.id)
      .executeTakeFirst();

    if (existing === undefined) {
      throw new Error('Runtime event id conflicts with an event outside the requested scope.');
    }

    if (this.retainForDays !== null && existing.retained_until === null) {
      const retained = await this.db
        .updateTable('runtime_events')
        .set({ retained_until: this.retainedUntil(toDate(existing.occurred_at)) })
        .where('tenant_id', '=', event.tenantId)
        .where('project_id', '=', event.projectId)
        .where('id', '=', event.id)
        .where('retained_until', 'is', null)
        .returningAll()
        .executeTakeFirst();

      if (retained !== undefined) {
        return toRuntimeEventStoreRow(retained);
      }

      existing = await this.db
        .selectFrom('runtime_events')
        .selectAll()
        .where('tenant_id', '=', event.tenantId)
        .where('project_id', '=', event.projectId)
        .where('id', '=', event.id)
        .executeTakeFirstOrThrow();
    }

    return toRuntimeEventStoreRow(existing);
  }

  async list(input: RuntimeEventStoreListInput): Promise<RuntimeEventStoreListResult> {
    if (!Number.isInteger(input.limit) || input.limit < 1) {
      throw new Error('Runtime event list limit must be a positive integer.');
    }

    const afterSequence = input.after === undefined || input.after === null
      ? 0
      : decodeRuntimeEventCursor(input.after).sequence;
    const now = this.now();

    if (afterSequence > 0) {
      const cursorRow = await this.db
        .selectFrom('runtime_events')
        .select(['retained_until'])
        .where('tenant_id', '=', input.tenantId)
        .where('project_id', '=', input.projectId)
        .where('sequence', '=', afterSequence)
        .executeTakeFirst();

      if (cursorRow !== undefined && isRetainedUntilExpired(cursorRow.retained_until, now)) {
        throw new RuntimeEventCursorExpiredError();
      }
    }

    let query = this.db
      .selectFrom('runtime_events')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('project_id', '=', input.projectId)
      .where('sequence', '>', afterSequence)
      .where((builder) =>
        builder.or([
          builder('retained_until', 'is', null),
          builder('retained_until', '>', now),
        ]),
      );

    if (input.eventDomain === 'job') {
      query = query.where('event_type', 'like', 'job.%');
    }

    if (input.workflowId !== undefined) {
      query = query.where(eventOrPersistedJobMetadataContains(input, {
        eventPayload: { workflowId: input.workflowId },
        jobMetadata: { workflowId: input.workflowId },
      }));
    }

    if (input.metadata !== undefined) {
      query = query.where(eventOrPersistedJobMetadataContains(input, {
        eventPayload: { metadata: input.metadata },
        jobMetadata: input.metadata,
      }));
    }

    const rows = await query
      .orderBy('sequence', 'asc')
      .limit(input.limit + 1)
      .execute();
    const hasMore = rows.length > input.limit;
    const events = rows.slice(0, input.limit).map(toRuntimeEventStoreRow);
    const last = events.at(-1);

    return {
      events,
      nextCursor: hasMore && last !== undefined ? last.cursor : null,
    };
  }

  private retainedUntil(occurredAt: Date): Date | null {
    return this.retainForDays === null ? null : new Date(occurredAt.getTime() + this.retainForDays * msPerDay);
  }
}

function jsonContains(value: Record<string, unknown>) {
  return sql<boolean>`${sql.ref('runtime_events.payload_json')} @> ${JSON.stringify(value)}::jsonb`;
}

function eventOrPersistedJobMetadataContains(
  scope: Pick<RuntimeEventStoreListInput, 'tenantId' | 'projectId'>,
  value: {
    readonly eventPayload: Record<string, unknown>;
    readonly jobMetadata: Record<string, unknown>;
  },
) {
  return sql<boolean>`(
    ${jsonContains(value.eventPayload)}
    or exists (
      select 1
      from jobs
      where jobs.tenant_id = ${scope.tenantId}
        and jobs.project_id = ${scope.projectId}
        and jobs.id::text = (${sql.ref('runtime_events.payload_json')} ->> 'jobId')
        and ${sql.ref('jobs.metadata_json')} @> ${JSON.stringify(value.jobMetadata)}::jsonb
    )
  )`;
}

function isRetainedUntilExpired(retainedUntil: Date | string | null, now: Date): boolean {
  return retainedUntil !== null && toDate(retainedUntil).getTime() <= now.getTime();
}

function toRuntimeEventStoreRow(
  row: Selectable<HelixDatabase['runtime_events']>,
): RuntimeEventStoreRow {
  const sequence = typeof row.sequence === 'number' ? row.sequence : Number(row.sequence);

  if (!Number.isSafeInteger(sequence) || sequence < 1) {
    throw new Error('Persisted runtime event sequence is outside the supported cursor range.');
  }

  return {
    sequence,
    tenantId: row.tenant_id,
    projectId: row.project_id,
    eventId: row.id,
    eventType: row.event_type,
    eventVersion: row.event_version,
    orderingKey: row.ordering_key,
    payload: cloneJsonObject(row.payload_json),
    occurredAt: toDate(row.occurred_at),
    recordedAt: toDate(row.recorded_at),
    projectedAt: toDate(row.projected_at),
    retainedUntil: row.retained_until === null ? null : toDate(row.retained_until),
    cursor: encodeRuntimeEventCursor({ sequence }),
  };
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? new Date(value) : new Date(value);
}

function isExpired(row: RuntimeEventStoreRow, now: Date): boolean {
  return row.retainedUntil !== null && row.retainedUntil.getTime() <= now.getTime();
}

async function matchesFilters(
  row: RuntimeEventStoreRow,
  input: Pick<RuntimeEventStoreListInput, 'workflowId' | 'metadata'>,
  lookupJobMetadata: RuntimeEventJobMetadataLookup | undefined,
): Promise<boolean> {
  const directWorkflowMatch = input.workflowId === undefined || row.payload.workflowId === input.workflowId;
  const directMetadataMatch = matchesMetadataRecord(row.payload.metadata, input.metadata);

  if (directWorkflowMatch && directMetadataMatch) {
    return true;
  }

  const jobId = typeof row.payload.jobId === 'string' ? row.payload.jobId : null;

  if (jobId === null || lookupJobMetadata === undefined) {
    return false;
  }

  const jobMetadata = await lookupJobMetadata({
    tenantId: row.tenantId,
    projectId: row.projectId,
    jobId,
  });

  if (jobMetadata === null) {
    return false;
  }

  const persistedWorkflowMatch =
    input.workflowId === undefined ||
    directWorkflowMatch ||
    jobMetadata.workflowId === input.workflowId;
  const persistedMetadataMatch =
    input.metadata === undefined ||
    directMetadataMatch ||
    matchesMetadataRecord(jobMetadata, input.metadata);

  return persistedWorkflowMatch && persistedMetadataMatch;
}

function matchesEventDomain(
  row: Pick<RuntimeEventStoreRow, 'eventType'>,
  eventDomain: RuntimeEventStoreListInput['eventDomain'],
): boolean {
  return eventDomain === undefined || row.eventType.startsWith(`${eventDomain}.`);
}

function matchesMetadataRecord(
  value: unknown,
  metadata: Readonly<Record<string, string>> | undefined,
): boolean {
  if (metadata === undefined) {
    return true;
  }

  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }

  const record = value as Record<string, unknown>;
  return Object.entries(metadata).every(([key, expected]) => record[key] === expected);
}

function cloneRow(row: RuntimeEventStoreRow): RuntimeEventStoreRow {
  return {
    ...row,
    payload: cloneJsonObject(row.payload),
    occurredAt: new Date(row.occurredAt),
    recordedAt: new Date(row.recordedAt),
    projectedAt: new Date(row.projectedAt),
    retainedUntil: row.retainedUntil === null ? null : new Date(row.retainedUntil),
  };
}

function cloneJsonObject(value: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}
