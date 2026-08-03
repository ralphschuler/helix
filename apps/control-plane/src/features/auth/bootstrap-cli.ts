import { readFile } from 'node:fs/promises';

import { createHelixDatabase } from '../../db/client.js';
import { createDatabaseLocalAuthService } from './local-auth-environment.js';
import type { BootstrapLocalAdminInput } from './local-auth-service.js';

export async function bootstrapLocalAdmin(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): Promise<void> {
  const db = createHelixDatabase();

  try {
    const service = createDatabaseLocalAuthService(db, environment);
    const input: BootstrapLocalAdminInput = {
      email: required(environment, 'HELIX_BOOTSTRAP_ADMIN_EMAIL'),
      password: await readBootstrapPassword(environment),
      displayName: environment.HELIX_BOOTSTRAP_ADMIN_NAME?.trim() || 'Helix Admin',
      ...optional('tenantSlug', environment.HELIX_BOOTSTRAP_TENANT_SLUG),
      ...optional('tenantName', environment.HELIX_BOOTSTRAP_TENANT_NAME),
      ...optional('organizationSlug', environment.HELIX_BOOTSTRAP_ORGANIZATION_SLUG),
      ...optional('organizationName', environment.HELIX_BOOTSTRAP_ORGANIZATION_NAME),
      ...optional('projectSlug', environment.HELIX_BOOTSTRAP_PROJECT_SLUG),
      ...optional('projectName', environment.HELIX_BOOTSTRAP_PROJECT_NAME),
    };
    const result = await service.bootstrapAdmin(input);

    if (result.status === 'already_configured') {
      process.stdout.write('Local authentication is already configured; no account was changed.\n');
      return;
    }

    process.stdout.write(
      `Created local Helix admin ${input.email.trim()} for tenant ${result.tenantId} and project ${result.projectId}.\n`,
    );
  } finally {
    await db.destroy();
  }
}

async function readBootstrapPassword(
  environment: Readonly<Record<string, string | undefined>>,
): Promise<string> {
  const passwordFile = environment.HELIX_BOOTSTRAP_ADMIN_PASSWORD_FILE?.trim();

  if (passwordFile) {
    return (await readFile(passwordFile, 'utf8')).replace(/[\r\n]+$/u, '');
  }

  return required(environment, 'HELIX_BOOTSTRAP_ADMIN_PASSWORD');
}

function required(
  environment: Readonly<Record<string, string | undefined>>,
  name: string,
): string {
  const value = environment[name];

  if (value === undefined || value.trim().length === 0) {
    throw new Error(`${name} must be configured.`);
  }

  return value;
}

function optional<Key extends string>(
  key: Key,
  value: string | undefined,
): { readonly [Property in Key]?: string } {
  return value === undefined || value.trim().length === 0
    ? {}
    : ({ [key]: value } as { readonly [Property in Key]?: string });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  bootstrapLocalAdmin().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
