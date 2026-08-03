import { describe, expect, it } from 'vitest';

import {
  assertProductionDatabaseConfiguration,
  createPostgresPoolConfig,
} from './client.js';

describe('PostgreSQL environment configuration', () => {
  it('rejects default and example passwords in production', () => {
    expect(() =>
      assertProductionDatabaseConfiguration({
        NODE_ENV: 'production',
        HELIX_POSTGRES_PASSWORD: 'helix_dev_password',
      }),
    ).toThrow(/non-placeholder/u);
    expect(() =>
      assertProductionDatabaseConfiguration({
        NODE_ENV: 'production',
        HELIX_POSTGRES_PASSWORD: 'replace-with-a-strong-database-password',
      }),
    ).toThrow(/non-placeholder/u);
  });

  it('accepts an explicit production password or managed database URL', () => {
    expect(() =>
      assertProductionDatabaseConfiguration({
        NODE_ENV: 'production',
        HELIX_POSTGRES_PASSWORD: 'ci-only-postgres-password',
      }),
    ).not.toThrow();
    expect(
      createPostgresPoolConfig({
        NODE_ENV: 'production',
        HELIX_DATABASE_URL: 'postgresql://helix:secret@database.example/helix',
      }),
    ).toMatchObject({
      application_name: 'helix-control-plane',
      connectionString: 'postgresql://helix:secret@database.example/helix',
    });
  });
});
