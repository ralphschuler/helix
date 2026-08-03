import { describe, expect, it } from 'vitest';

import {
  RuntimeEventCursorExpiredError,
  type RuntimeEventStoreProjection,
  type RuntimeEventStoreRow,
} from './event-store.js';
import { createRuntimeEventSseStream } from './live-event-stream.js';

const scope = { tenantId: 'tenant-1', projectId: 'project-1' };

function row(overrides: Partial<RuntimeEventStoreRow> = {}): RuntimeEventStoreRow {
  return {
    sequence: 1,
    tenantId: scope.tenantId,
    projectId: scope.projectId,
    eventId: 'event-1',
    eventType: 'job.created',
    eventVersion: 1,
    orderingKey: 'job:job-1',
    payload: { jobId: 'job-1' },
    occurredAt: new Date('2026-08-03T08:00:00.000Z'),
    recordedAt: new Date('2026-08-03T08:00:01.000Z'),
    projectedAt: new Date('2026-08-03T08:00:02.000Z'),
    retainedUntil: null,
    cursor: 'hes_cursor-1',
    ...overrides,
  };
}

function storeWithList(
  list: RuntimeEventStoreProjection['list'],
): RuntimeEventStoreProjection {
  return {
    async project() {
      return row();
    },
    list,
  };
}

describe('live runtime event stream', () => {
  it('turns retention expiry after headers into a stable terminal SSE event', async () => {
    const stream = createRuntimeEventSseStream({
      store: storeWithList(async () => {
        throw new RuntimeEventCursorExpiredError();
      }),
      input: { ...scope, after: 'hes_cursor-1', limit: 10 },
      initial: { events: [], nextCursor: null },
      pollIntervalMs: 1,
      heartbeatIntervalMs: 100,
      async sleep() {
        return;
      },
    });
    const reader = stream.getReader();
    const result = await reader.read();

    expect(new TextDecoder().decode(result.value)).toBe(
      'event: helix.error\ndata: {"error":"retention_expired"}\n\n',
    );
    await expect(reader.read()).resolves.toMatchObject({ done: true });
    reader.releaseLock();
  });

  it('errors before writing a row returned outside the authenticated scope', async () => {
    const stream = createRuntimeEventSseStream({
      store: storeWithList(async () => ({ events: [], nextCursor: null })),
      input: { ...scope, after: null, limit: 10 },
      initial: {
        events: [row({ tenantId: 'other-tenant', projectId: 'other-project' })],
        nextCursor: null,
      },
    });
    const reader = stream.getReader();

    await expect(reader.read()).rejects.toThrow(
      'Runtime event store returned an event outside the requested scope.',
    );
    reader.releaseLock();
  });

  it('closes before another event can be delivered after authorization is revoked', async () => {
    let now = 0;
    let listCalls = 0;
    const stream = createRuntimeEventSseStream({
      store: storeWithList(async () => {
        listCalls += 1;
        return { events: [row({ eventId: 'must-not-be-delivered' })], nextCursor: null };
      }),
      input: { ...scope, after: null, limit: 10 },
      initial: { events: [], nextCursor: null },
      pollIntervalMs: 1,
      heartbeatIntervalMs: 100,
      reauthorizationIntervalMs: 1,
      now: () => now,
      async reauthorize() {
        return false;
      },
      async sleep(durationMs) {
        now += durationMs;
      },
    });
    const reader = stream.getReader();
    const result = await reader.read();
    const body = new TextDecoder().decode(result.value);

    expect(body).toBe(
      'event: helix.error\ndata: {"error":"authorization_expired"}\n\n',
    );
    expect(body).not.toContain('must-not-be-delivered');
    expect(listCalls).toBe(0);
    await expect(reader.read()).resolves.toMatchObject({ done: true });
    reader.releaseLock();
  });
});
