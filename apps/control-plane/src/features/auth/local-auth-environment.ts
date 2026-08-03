import type { Kysely } from 'kysely';

import type { HelixDatabase } from '../../db/schema.js';
import { KyselyLocalAuthRepository } from './local-auth-repository.js';
import { LocalAuthConfigurationError, LocalAuthService } from './local-auth-service.js';

export type LocalAuthEnvironment = Readonly<Record<string, string | undefined>>;

export function createDatabaseLocalAuthService(
  db: Kysely<HelixDatabase>,
  environment: LocalAuthEnvironment = process.env,
): LocalAuthService {
  return new LocalAuthService({
    repository: new KyselyLocalAuthRepository(db),
    sessionSecret: readRequiredSecret(environment, 'HELIX_SESSION_SECRET'),
    idleTtlMillis: readPositiveInteger(
      environment.HELIX_SESSION_IDLE_TTL_SECONDS,
      24 * 60 * 60,
      'HELIX_SESSION_IDLE_TTL_SECONDS',
    ) * 1000,
    absoluteTtlMillis: readPositiveInteger(
      environment.HELIX_SESSION_ABSOLUTE_TTL_SECONDS,
      7 * 24 * 60 * 60,
      'HELIX_SESSION_ABSOLUTE_TTL_SECONDS',
    ) * 1000,
  });
}

export function useSecureAuthCookies(
  environment: LocalAuthEnvironment = process.env,
): boolean {
  const configured = environment.HELIX_COOKIE_SECURE?.trim().toLocaleLowerCase('en-US');

  if (configured === undefined || configured.length === 0) {
    return environment.NODE_ENV === 'production';
  }

  if (configured === 'true') {
    return true;
  }

  if (configured === 'false') {
    return false;
  }

  throw new LocalAuthConfigurationError('HELIX_COOKIE_SECURE must be true or false.');
}

function readRequiredSecret(environment: LocalAuthEnvironment, name: string): string {
  const value = environment[name];

  if (value === undefined || value.trim().length === 0) {
    throw new LocalAuthConfigurationError(`${name} must be configured.`);
  }

  return value;
}

function readPositiveInteger(
  configured: string | undefined,
  fallback: number,
  name: string,
): number {
  if (configured === undefined || configured.trim().length === 0) {
    return fallback;
  }

  const parsed = Number.parseInt(configured, 10);

  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new LocalAuthConfigurationError(`${name} must be a positive integer.`);
  }

  return parsed;
}
