import { readFile } from 'node:fs/promises';

import { createHelixDatabase } from '../../db/client.js';
import { createDatabaseLocalAuthService } from './local-auth-environment.js';

export async function resetLocalPassword(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): Promise<void> {
  const db = createHelixDatabase();

  try {
    const service = createDatabaseLocalAuthService(db, environment);
    const email = required(environment, 'HELIX_RESET_PASSWORD_EMAIL');
    const password = await readResetPassword(environment);
    const updated = await service.resetPassword(email, password);

    if (!updated) {
      throw new Error('No local user matched HELIX_RESET_PASSWORD_EMAIL.');
    }

    process.stdout.write(
      `Reset the local password for ${email.trim()} and revoked active sessions.\n`,
    );
  } finally {
    await db.destroy();
  }
}

async function readResetPassword(
  environment: Readonly<Record<string, string | undefined>>,
): Promise<string> {
  const passwordFile = environment.HELIX_RESET_PASSWORD_FILE?.trim();

  if (passwordFile) {
    return (await readFile(passwordFile, 'utf8')).replace(/[\r\n]+$/u, '');
  }

  return required(environment, 'HELIX_RESET_PASSWORD');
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

if (import.meta.url === `file://${process.argv[1]}`) {
  resetLocalPassword().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
