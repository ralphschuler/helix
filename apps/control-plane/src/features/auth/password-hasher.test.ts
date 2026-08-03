import { describe, expect, it } from 'vitest';

import {
  PasswordValidationError,
  dummyPasswordHash,
  hashPassword,
  needsPasswordRehash,
  verifyPassword,
} from './password-hasher.js';

describe('local password hashing', () => {
  it('stores a salted memory-hard hash and verifies only the matching password', async () => {
    const password = 'correct horse battery staple';
    const first = await hashPassword(password);
    const second = await hashPassword(password);

    expect(first).toMatch(/^scrypt\$32768\$8\$1\$/u);
    expect(first).not.toContain(password);
    expect(first).not.toBe(second);
    await expect(verifyPassword(password, first)).resolves.toBe(true);
    await expect(verifyPassword('incorrect password', first)).resolves.toBe(false);
    expect(needsPasswordRehash(first)).toBe(false);
  });

  it('rejects weak new passwords and malformed or attacker-controlled hashes', async () => {
    await expect(hashPassword('too-short')).rejects.toBeInstanceOf(PasswordValidationError);
    await expect(
      hashPassword('replace-with-a-strong-unique-passphrase'),
    ).rejects.toThrow(/Replace the example password/u);
    await expect(
      verifyPassword('correct horse battery staple', 'scrypt$999999999$8$1$c2FsdA$aGFzaA'),
    ).resolves.toBe(false);
    expect(needsPasswordRehash('not-a-password-hash')).toBe(true);
  });

  it('provides a valid fixed dummy hash for timing-safe unknown-user checks', async () => {
    await expect(verifyPassword('not-the-user-password', dummyPasswordHash)).resolves.toBe(true);
    await expect(verifyPassword('anything else', dummyPasswordHash)).resolves.toBe(false);
  });
});
