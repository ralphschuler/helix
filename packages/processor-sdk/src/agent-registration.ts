import {
  exchangeAgentRegistrationCredentialRequestSchema,
  issuedAgentTokenSchema,
  type IssuedAgentToken,
} from '@helix/contracts';

import { HelixRequestValidationError } from './errors.js';
import { HelixHttpClient, type FetchLike, type RequestOptions } from './http-client.js';

export type { IssuedAgentToken } from '@helix/contracts';

const defaultRefreshBeforeExpiryMs = 60_000;
const redactedSecret = '[REDACTED]';

export interface ExchangeAgentRegistrationCredentialOptions extends RequestOptions {
  readonly baseUrl: string | URL;
  readonly registrationCredential: string;
  readonly fetch?: FetchLike;
  readonly defaultHeaders?: Readonly<Record<string, string>>;
}

export interface AgentTokenProviderOptions
  extends ExchangeAgentRegistrationCredentialOptions {
  /** Refreshes this many milliseconds before the cached token expires. Defaults to 60 seconds. */
  readonly refreshBeforeExpiryMs?: number;
}

export type AgentTokenProvider = () => Promise<string>;

/** Exchanges the long-lived registration credential for a short-lived agent token. */
export async function exchangeAgentRegistrationCredential(
  options: ExchangeAgentRegistrationCredentialOptions,
): Promise<IssuedAgentToken> {
  const operation = 'agents.exchangeRegistrationCredential';
  const body = parseExchangeRequest(operation, options.registrationCredential);
  const defaultHeaders = withoutAuthorization(options.defaultHeaders);
  const requestHeaders = withoutAuthorization(options.headers);

  const http = new HelixHttpClient({
    baseUrl: options.baseUrl,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(defaultHeaders === undefined ? {} : { defaultHeaders }),
  });

  return http.json({
    operation,
    method: 'POST',
    path: 'api/v1/agents/token',
    body,
    schema: issuedAgentTokenSchema,
    redactInvalidResponseBody: redactAgentTokenResponse,
    ...(requestHeaders === undefined ? {} : { headers: requestHeaders }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
}

/**
 * Creates a lazy agent-token source for HelixProcessorClient. Tokens are cached, refreshes are
 * coalesced, and a still-valid cached token remains usable when an early refresh transiently fails.
 */
export function createAgentTokenProvider(
  options: AgentTokenProviderOptions,
): AgentTokenProvider {
  const refreshBeforeExpiryMs = options.refreshBeforeExpiryMs ?? defaultRefreshBeforeExpiryMs;

  if (
    !Number.isInteger(refreshBeforeExpiryMs) ||
    refreshBeforeExpiryMs < 0 ||
    !Number.isSafeInteger(refreshBeforeExpiryMs)
  ) {
    throw new HelixRequestValidationError(
      'agents.createTokenProvider.refreshBeforeExpiryMs',
      undefined,
    );
  }

  const exchangeOptions: ExchangeAgentRegistrationCredentialOptions = {
    baseUrl: options.baseUrl,
    registrationCredential: options.registrationCredential,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.defaultHeaders === undefined
      ? {}
      : { defaultHeaders: options.defaultHeaders }),
    ...(options.headers === undefined ? {} : { headers: options.headers }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };
  let cached: IssuedAgentToken | undefined;
  let refreshInFlight: Promise<IssuedAgentToken> | undefined;

  return async () => {
    if (cached !== undefined && millisecondsUntilExpiry(cached) > refreshBeforeExpiryMs) {
      return cached.token;
    }

    refreshInFlight ??= Promise.resolve()
      .then(() => exchangeAgentRegistrationCredential(exchangeOptions))
      .then((issued) => {
        cached = issued;
        return issued;
      })
      .finally(() => {
        refreshInFlight = undefined;
      });

    try {
      return (await refreshInFlight).token;
    } catch (error) {
      if (cached !== undefined && millisecondsUntilExpiry(cached) > 0) {
        return cached.token;
      }

      throw error;
    }
  };
}

function parseExchangeRequest(
  operation: string,
  registrationCredential: string,
): { readonly registrationCredential: string } {
  try {
    return exchangeAgentRegistrationCredentialRequestSchema.parse({
      registrationCredential,
    });
  } catch (error) {
    throw new HelixRequestValidationError(operation, error);
  }
}

function millisecondsUntilExpiry(issued: IssuedAgentToken): number {
  return Date.parse(issued.expiresAt) - Date.now();
}

function withoutAuthorization(
  headers: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> | undefined {
  if (headers === undefined) {
    return undefined;
  }

  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => name.trim().toLowerCase() !== 'authorization'),
  );
}

function redactAgentTokenResponse(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.replace(/hat_[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+/gu, redactedSecret);
  }

  if (Array.isArray(value)) {
    return value.map(redactAgentTokenResponse);
  }

  if (!isRecord(value)) {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, entryValue]) => [
      key,
      isSecretField(key) ? redactedSecret : redactAgentTokenResponse(entryValue),
    ]),
  );
}

function isSecretField(key: string): boolean {
  const normalized = key.replace(/[^a-zA-Z0-9]/gu, '').toLowerCase();
  return normalized.endsWith('token') || normalized.endsWith('credential');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
