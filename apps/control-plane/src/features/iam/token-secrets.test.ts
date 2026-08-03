import { pbkdf2Sync } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { hashTokenSecret, verifyTokenSecret } from './token-secrets.js';

const pepper = 'test-token-secret-pepper-that-is-at-least-32-bytes';
const environment = { NODE_ENV: 'production', HELIX_TOKEN_SECRET_PEPPER: pepper };
const secret = 'hpx_public.32-byte-random-machine-secret';

describe('machine credential secret hashing', () => {
  it('uses a versioned keyed HMAC for newly issued high-entropy credentials', async () => {
    const storedHash = hashTokenSecret(secret, environment);

    expect(storedHash).toMatch(/^hmac-sha256:[a-f0-9]{64}$/u);
    expect(storedHash).not.toContain(secret);
    await expect(verifyTokenSecret(storedHash, secret, environment)).resolves.toBe(true);
    await expect(verifyTokenSecret(storedHash, `${secret}-wrong`, environment)).resolves.toBe(false);
  });

  it('verifies legacy PBKDF2 hashes during migration without admitting an unbounded queue', async () => {
    const legacyHash = pbkdf2Sync(secret, pepper, 210_000, 32, 'sha256').toString('hex');

    await expect(verifyTokenSecret(legacyHash, secret, environment)).resolves.toBe(true);
    await expect(verifyTokenSecret(legacyHash, `${secret}-wrong`, environment)).resolves.toBe(false);

    const concurrent = await Promise.all([
      verifyTokenSecret(legacyHash, secret, environment),
      verifyTokenSecret(legacyHash, secret, environment),
      verifyTokenSecret(legacyHash, secret, environment),
    ]);
    expect(concurrent.filter(Boolean)).toHaveLength(2);
  });

  it('rejects malformed or unknown hash schemes without expensive legacy work', async () => {
    await expect(verifyTokenSecret('argon2:not-supported', secret, environment)).resolves.toBe(false);
    await expect(verifyTokenSecret('hmac-sha256:not-hex', secret, environment)).resolves.toBe(false);
  });
});
