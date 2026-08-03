import { HelixSseError } from './errors.js';

export interface HelixSseEvent<T = unknown> {
  readonly id: string | null;
  readonly event: string;
  readonly data: T;
}

export interface HelixRuntimeEvent {
  readonly cursor: string;
  readonly id: string;
  readonly type: string;
  readonly version: number;
  readonly orderingKey: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly occurredAt: string;
  readonly recordedAt: string;
}

export async function* parseHelixEventStream(
  response: Response,
): AsyncGenerator<HelixRuntimeEvent> {
  if (response.body === null) {
    throw new HelixSseError('Helix event stream response did not contain a body.');
  }

  for await (const event of parseSse(response.body)) {
    yield parseRuntimeEvent(event);
  }
}

async function* parseSse(
  stream: ReadableStream<Uint8Array>,
): AsyncGenerator<HelixSseEvent<string>> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let dataLines: string[] = [];
  let id: string | null = null;
  let event = 'message';
  let completed = false;

  const dispatch = (): HelixSseEvent<string> | null => {
    if (dataLines.length === 0) {
      return null;
    }

    const parsed = { id, event, data: dataLines.join('\n') };
    dataLines = [];
    event = 'message';
    return parsed;
  };

  const processLine = (line: string): HelixSseEvent<string> | null => {
    if (line.length === 0) {
      return dispatch();
    }

    if (line.startsWith(':')) {
      return null;
    }

    const separatorIndex = line.indexOf(':');
    const field = separatorIndex === -1 ? line : line.slice(0, separatorIndex);
    let value = separatorIndex === -1 ? '' : line.slice(separatorIndex + 1);

    if (value.startsWith(' ')) {
      value = value.slice(1);
    }

    if (field === 'data') {
      dataLines.push(value);
    } else if (field === 'event') {
      event = value;
    } else if (field === 'id' && !value.includes('\0')) {
      id = value;
    }

    return null;
  };

  try {
    while (true) {
      const result = await reader.read();

      if (result.done) {
        buffer += decoder.decode();
        break;
      }

      buffer += decoder.decode(result.value, { stream: true });
      const lines = buffer.split(/\r?\n/u);
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        const parsed = processLine(line);

        if (parsed !== null) {
          yield parsed;
        }
      }
    }

    if (buffer.length > 0) {
      const parsed = processLine(buffer.replace(/\r$/u, ''));

      if (parsed !== null) {
        yield parsed;
      }
    }

    const finalEvent = dispatch();

    if (finalEvent !== null) {
      yield finalEvent;
    }

    completed = true;
  } finally {
    if (!completed) {
      try {
        await reader.cancel();
      } catch {
        // Preserve the original stream/consumer error when cancellation also fails.
      }
    }

    reader.releaseLock();
  }
}

function parseRuntimeEvent(event: HelixSseEvent<string>): HelixRuntimeEvent {
  let data: unknown;

  try {
    data = JSON.parse(event.data) as unknown;
  } catch (error) {
    throw new HelixSseError('Helix event stream contained invalid JSON data.', error);
  }

  if (event.event === 'helix.error') {
    const code = isRecord(data) && typeof data.error === 'string'
      ? data.error
      : 'unknown_error';
    throw new HelixSseError(`Helix event stream closed with ${code}.`);
  }

  if (
    event.id === null ||
    !isRecord(data) ||
    typeof data.id !== 'string' ||
    typeof data.type !== 'string' ||
    !Number.isInteger(data.version) ||
    typeof data.orderingKey !== 'string' ||
    !isRecord(data.payload) ||
    typeof data.occurredAt !== 'string' ||
    typeof data.recordedAt !== 'string'
  ) {
    throw new HelixSseError('Helix event stream contained an invalid runtime event.');
  }

  return {
    cursor: event.id,
    id: data.id,
    type: data.type,
    version: data.version as number,
    orderingKey: data.orderingKey,
    payload: data.payload,
    occurredAt: data.occurredAt,
    recordedAt: data.recordedAt,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
