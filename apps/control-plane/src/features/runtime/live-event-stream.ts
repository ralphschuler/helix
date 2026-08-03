import { setTimeout as delay } from 'node:timers/promises';

import {
  RuntimeEventCursorExpiredError,
  type RuntimeEventStoreListInput,
  type RuntimeEventStoreListResult,
  type RuntimeEventStoreProjection,
  type RuntimeEventStoreRow,
} from './event-store.js';

const defaultPollIntervalMs = 1_000;
const defaultHeartbeatIntervalMs = 15_000;
const defaultReauthorizationIntervalMs = 15_000;
const maxIntervalMs = 300_000;

export type RuntimeEventStreamSleep = (
  durationMs: number,
  signal?: AbortSignal,
) => Promise<void>;

export interface RuntimeEventStreamConfiguration {
  readonly pollIntervalMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly reauthorizationIntervalMs?: number;
  readonly sleep?: RuntimeEventStreamSleep;
  readonly now?: () => number;
}

export interface CreateRuntimeEventSseStreamOptions extends RuntimeEventStreamConfiguration {
  readonly store: RuntimeEventStoreProjection;
  readonly input: RuntimeEventStoreListInput;
  readonly initial: RuntimeEventStoreListResult;
  readonly reauthorize?: () => Promise<boolean>;
  readonly signal?: AbortSignal;
}

/**
 * Continues from a preflight page that was fetched before response headers.
 * Preflight keeps invalid/expired cursor responses available as normal HTTP errors.
 */
export function createRuntimeEventSseStream(
  options: CreateRuntimeEventSseStreamOptions,
): ReadableStream<Uint8Array> {
  const pollIntervalMs = normalizeInterval(
    options.pollIntervalMs,
    defaultPollIntervalMs,
    'pollIntervalMs',
  );
  const heartbeatIntervalMs = normalizeInterval(
    options.heartbeatIntervalMs,
    defaultHeartbeatIntervalMs,
    'heartbeatIntervalMs',
  );
  const reauthorizationIntervalMs = normalizeInterval(
    options.reauthorizationIntervalMs,
    defaultReauthorizationIntervalMs,
    'reauthorizationIntervalMs',
  );
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const encoder = new TextEncoder();
  const controller = new AbortController();
  let canceled = false;
  let wakeCapacityWaiter: (() => void) | null = null;
  let removeRequestAbortListener = (): void => undefined;
  const wakeForCapacity = (): void => {
    const wake = wakeCapacityWaiter;
    wakeCapacityWaiter = null;
    wake?.();
  };
  controller.signal.addEventListener('abort', wakeForCapacity);

  if (options.signal !== undefined) {
    const abortFromRequest = () => controller.abort(options.signal?.reason);

    if (options.signal.aborted) {
      abortFromRequest();
    } else {
      options.signal.addEventListener('abort', abortFromRequest, { once: true });
      removeRequestAbortListener = () =>
        options.signal?.removeEventListener('abort', abortFromRequest);
    }
  }

  return new ReadableStream<Uint8Array>({
    start(streamController) {
      void pumpRuntimeEvents({
        store: options.store,
        input: options.input,
        initial: options.initial,
        pollIntervalMs,
        heartbeatIntervalMs,
        reauthorizationIntervalMs,
        sleep,
        now,
        reauthorize: options.reauthorize ?? allowStream,
        signal: controller.signal,
        async write(chunk) {
          while (
            !canceled &&
            !controller.signal.aborted &&
            (streamController.desiredSize ?? 0) <= 0
          ) {
            await new Promise<void>((resolve) => {
              wakeCapacityWaiter = resolve;
            });
          }

          if (!canceled && !controller.signal.aborted) {
            streamController.enqueue(encoder.encode(chunk));
          }
        },
      })
        .then(() => {
          if (!canceled) {
            streamController.close();
          }
        })
        .catch((error: unknown) => {
          if (canceled) {
            return;
          }

          if (controller.signal.aborted) {
            streamController.close();
            return;
          }

          if (error instanceof RuntimeEventCursorExpiredError) {
            streamController.enqueue(encoder.encode(formatStreamError('retention_expired')));
            streamController.close();
            return;
          }

          streamController.error(error);
        })
        .finally(() => {
          controller.signal.removeEventListener('abort', wakeForCapacity);
          removeRequestAbortListener();
        });
    },
    pull() {
      wakeForCapacity();
    },
    cancel(reason) {
      canceled = true;
      controller.abort(reason);
      wakeForCapacity();
      removeRequestAbortListener();
    },
  });
}

interface PumpRuntimeEventsOptions {
  readonly store: RuntimeEventStoreProjection;
  readonly input: RuntimeEventStoreListInput;
  readonly initial: RuntimeEventStoreListResult;
  readonly pollIntervalMs: number;
  readonly heartbeatIntervalMs: number;
  readonly reauthorizationIntervalMs: number;
  readonly sleep: RuntimeEventStreamSleep;
  readonly now: () => number;
  readonly reauthorize: () => Promise<boolean>;
  readonly signal: AbortSignal;
  readonly write: (chunk: string) => Promise<void>;
}

async function pumpRuntimeEvents(options: PumpRuntimeEventsOptions): Promise<void> {
  let page = options.initial;
  let after = options.input.after ?? null;
  let lastWriteAt = options.now();
  let lastAuthorizationAt = options.now();

  while (!options.signal.aborted) {
    if (
      options.now() - lastAuthorizationAt >= options.reauthorizationIntervalMs &&
      !(await options.reauthorize())
    ) {
      await options.write(formatStreamError('authorization_expired'));
      return;
    }
    if (options.now() - lastAuthorizationAt >= options.reauthorizationIntervalMs) {
      lastAuthorizationAt = options.now();
    }

    assertRowsStayInScope(page.events, options.input);

    if (page.events.length > 0) {
      await options.write(formatSseEvents(page.events));
      after = page.events.at(-1)?.cursor ?? after;
      lastWriteAt = options.now();
    } else {
      const untilHeartbeat = Math.max(
        1,
        options.heartbeatIntervalMs - (options.now() - lastWriteAt),
      );
      const untilReauthorization = Math.max(
        1,
        options.reauthorizationIntervalMs - (options.now() - lastAuthorizationAt),
      );
      await options.sleep(
        Math.min(options.pollIntervalMs, untilHeartbeat, untilReauthorization),
        options.signal,
      );

      if (options.signal.aborted) {
        return;
      }

      if (
        options.now() - lastAuthorizationAt >= options.reauthorizationIntervalMs &&
        !(await options.reauthorize())
      ) {
        await options.write(formatStreamError('authorization_expired'));
        return;
      }
      if (options.now() - lastAuthorizationAt >= options.reauthorizationIntervalMs) {
        lastAuthorizationAt = options.now();
      }

      if (options.now() - lastWriteAt >= options.heartbeatIntervalMs) {
        await options.write(': helix keepalive\n\n');
        lastWriteAt = options.now();
      }
    }

    if (options.signal.aborted) {
      return;
    }

    page = await options.store.list({
      tenantId: options.input.tenantId,
      projectId: options.input.projectId,
      ...(options.input.eventDomain === undefined
        ? {}
        : { eventDomain: options.input.eventDomain }),
      ...(options.input.workflowId === undefined
        ? {}
        : { workflowId: options.input.workflowId }),
      ...(options.input.metadata === undefined ? {} : { metadata: options.input.metadata }),
      after,
      limit: options.input.limit,
    });
  }
}

export function formatSseEvents(events: readonly RuntimeEventStoreRow[]): string {
  return events
    .map(
      (event) => `${[
        `id: ${event.cursor}`,
        `event: ${event.eventType}`,
        `data: ${JSON.stringify({
          id: event.eventId,
          type: event.eventType,
          version: event.eventVersion,
          orderingKey: event.orderingKey,
          payload: event.payload,
          occurredAt: event.occurredAt.toISOString(),
          recordedAt: event.recordedAt.toISOString(),
        })}`,
      ].join('\n')}\n\n`,
    )
    .join('');
}

function formatStreamError(error: 'authorization_expired' | 'retention_expired'): string {
  return `event: helix.error\ndata: ${JSON.stringify({ error })}\n\n`;
}

async function allowStream(): Promise<boolean> {
  return true;
}

function assertRowsStayInScope(
  rows: readonly RuntimeEventStoreRow[],
  input: RuntimeEventStoreListInput,
): void {
  if (
    rows.some(
      (row) =>
        row.tenantId !== input.tenantId ||
        row.projectId !== input.projectId ||
        (input.eventDomain === 'job' && !row.eventType.startsWith('job.')),
    )
  ) {
    throw new Error('Runtime event store returned an event outside the requested scope.');
  }
}

function normalizeInterval(
  value: number | undefined,
  fallback: number,
  name: string,
): number {
  const interval = value ?? fallback;

  if (!Number.isSafeInteger(interval) || interval < 1 || interval > maxIntervalMs) {
    throw new Error(`${name} must be an integer between 1 and ${String(maxIntervalMs)}.`);
  }

  return interval;
}

async function defaultSleep(durationMs: number, signal?: AbortSignal): Promise<void> {
  await delay(durationMs, undefined, { signal });
}
