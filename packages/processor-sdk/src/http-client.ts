import {
  HelixApiError,
  HelixNetworkError,
  HelixResponseValidationError,
} from './errors.js';

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export type AccessToken = string | (() => string | Promise<string>);

export interface RequestOptions {
  readonly signal?: AbortSignal;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface ResponseSchema<T> {
  readonly parse: (value: unknown) => T;
}

interface JsonRequest<T> extends RequestOptions {
  readonly operation: string;
  readonly method: 'GET' | 'POST' | 'PATCH';
  readonly path: string;
  readonly body?: unknown;
  readonly schema: ResponseSchema<T>;
  readonly redactInvalidResponseBody?: (responseBody: unknown) => unknown;
}

export class HelixHttpClient {
  private readonly baseUrl: URL;
  private readonly token: AccessToken | undefined;
  private readonly fetchImplementation: FetchLike;
  private readonly defaultHeaders: Readonly<Record<string, string>>;

  constructor(options: {
    readonly baseUrl: string | URL;
    readonly token?: AccessToken;
    readonly fetch?: FetchLike;
    readonly defaultHeaders?: Readonly<Record<string, string>>;
  }) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.token = options.token;
    this.fetchImplementation = options.fetch ?? globalThis.fetch;
    this.defaultHeaders = options.defaultHeaders ?? {};

    if (typeof this.fetchImplementation !== 'function') {
      throw new TypeError('A fetch implementation is required.');
    }
  }

  async json<T>(request: JsonRequest<T>): Promise<T> {
    const headers = new Headers(this.defaultHeaders);

    for (const [name, value] of Object.entries(request.headers ?? {})) {
      headers.set(name, value);
    }

    if (this.token !== undefined) {
      headers.set('authorization', `Bearer ${await resolveToken(this.token)}`);
    }
    headers.set('content-type', 'application/json');

    const init: RequestInit = {
      body: JSON.stringify(request.body ?? {}),
      headers,
      method: request.method,
    };

    if (request.method === 'GET') {
      delete init.body;
      headers.delete('content-type');
    }

    if (request.signal !== undefined) {
      init.signal = request.signal;
    }

    let response: Response;

    try {
      response = await this.fetchImplementation(new URL(request.path, this.baseUrl), init);
    } catch (error) {
      if (request.signal?.aborted === true) {
        throw error;
      }

      throw new HelixNetworkError(
        `${request.method} ${request.path} could not reach the Helix API.`,
        error,
      );
    }

    const responseBody = await readResponseBody(response);

    if (!response.ok) {
      throw createApiError(response.status, responseBody);
    }

    try {
      return request.schema.parse(responseBody);
    } catch (error) {
      throw new HelixResponseValidationError(
        request.operation,
        request.redactInvalidResponseBody?.(responseBody) ?? responseBody,
        error,
      );
    }
  }
}

function normalizeBaseUrl(value: string | URL): URL {
  const url = new URL(value);

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new TypeError('Helix baseUrl must use http or https.');
  }

  if (url.search.length > 0 || url.hash.length > 0) {
    throw new TypeError('Helix baseUrl must not contain a query string or fragment.');
  }

  if (!url.pathname.endsWith('/')) {
    url.pathname += '/';
  }

  return url;
}

async function resolveToken(token: AccessToken): Promise<string> {
  const value = typeof token === 'function' ? await token() : token;

  if (value.trim().length === 0) {
    throw new TypeError('Helix agent token must not be blank.');
  }

  return value;
}

async function readResponseBody(response: Response): Promise<unknown> {
  const text = await response.text();

  if (text.length === 0) {
    return null;
  }

  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function createApiError(status: number, responseBody: unknown): HelixApiError {
  if (isRecord(responseBody)) {
    if (typeof responseBody.error === 'string') {
      return new HelixApiError({
        status,
        code: responseBody.error,
        ...(typeof responseBody.message === 'string' ? { message: responseBody.message } : {}),
        ...(responseBody.details === undefined ? {} : { details: responseBody.details }),
        responseBody,
      });
    }

    if (isRecord(responseBody.error) && typeof responseBody.error.code === 'string') {
      return new HelixApiError({
        status,
        code: responseBody.error.code,
        ...(typeof responseBody.error.message === 'string'
          ? { message: responseBody.error.message }
          : {}),
        ...(responseBody.error.details === undefined
          ? {}
          : { details: responseBody.error.details }),
        responseBody,
      });
    }
  }

  return new HelixApiError({ status, code: `http_${status}`, responseBody });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
