import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

const algorithm = 'scrypt';
const cost = 32_768;
const blockSize = 8;
const parallelization = 1;
const keyLength = 32;
const saltLength = 16;
const maxMemory = 64 * 1024 * 1024;
const minimumPasswordLength = 12;
const maximumPasswordBytes = 4_096;
const examplePasswordPlaceholder = 'replace-with-a-strong-unique-passphrase';

export const dummyPasswordHash =
  'scrypt$32768$8$1$aGVsaXgtbG9jYWwtYXV0aC1kdW1teS1zYWx0$owo9pzhAzLMAK2GQT9E_yuGeSbYmmCbsaYewSMRJNzg';

export class PasswordValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PasswordValidationError';
  }
}

export async function hashPassword(password: string): Promise<string> {
  assertValidNewPassword(password);

  const salt = randomBytes(saltLength);
  const derivedKey = await deriveKey(password, salt, {
    N: cost,
    p: parallelization,
    r: blockSize,
  });

  return [
    algorithm,
    cost,
    blockSize,
    parallelization,
    salt.toString('base64url'),
    derivedKey.toString('base64url'),
  ].join('$');
}

export async function verifyPassword(password: string, encodedHash: string): Promise<boolean> {
  const parsed = parsePasswordHash(encodedHash);

  if (parsed === null || Buffer.byteLength(password, 'utf8') > maximumPasswordBytes) {
    return false;
  }

  const derivedKey = await deriveKey(password, parsed.salt, {
    N: parsed.cost,
    p: parsed.parallelization,
    r: parsed.blockSize,
  });

  return (
    derivedKey.length === parsed.derivedKey.length &&
    timingSafeEqual(derivedKey, parsed.derivedKey)
  );
}

export function needsPasswordRehash(encodedHash: string): boolean {
  const parsed = parsePasswordHash(encodedHash);

  return (
    parsed === null ||
    parsed.cost !== cost ||
    parsed.blockSize !== blockSize ||
    parsed.parallelization !== parallelization ||
    parsed.derivedKey.length !== keyLength
  );
}

export function assertValidNewPassword(password: string): void {
  if (password === examplePasswordPlaceholder) {
    throw new PasswordValidationError('Replace the example password before starting Helix.');
  }

  if (password.length < minimumPasswordLength) {
    throw new PasswordValidationError(
      `Password must contain at least ${minimumPasswordLength} characters.`,
    );
  }

  if (Buffer.byteLength(password, 'utf8') > maximumPasswordBytes) {
    throw new PasswordValidationError('Password is too long.');
  }
}

interface ParsedPasswordHash {
  readonly cost: number;
  readonly blockSize: number;
  readonly parallelization: number;
  readonly salt: Buffer;
  readonly derivedKey: Buffer;
}

function parsePasswordHash(encodedHash: string): ParsedPasswordHash | null {
  const [name, rawCost, rawBlockSize, rawParallelization, rawSalt, rawDerivedKey, ...rest] =
    encodedHash.split('$');

  if (
    name !== algorithm ||
    rest.length > 0 ||
    rawCost === undefined ||
    rawBlockSize === undefined ||
    rawParallelization === undefined ||
    rawSalt === undefined ||
    rawDerivedKey === undefined
  ) {
    return null;
  }

  const parsedCost = Number.parseInt(rawCost, 10);
  const parsedBlockSize = Number.parseInt(rawBlockSize, 10);
  const parsedParallelization = Number.parseInt(rawParallelization, 10);

  // Only parameters issued by this application are accepted. This avoids letting a
  // corrupted database turn password verification into an unbounded resource request.
  if (
    parsedCost !== cost ||
    parsedBlockSize !== blockSize ||
    parsedParallelization !== parallelization
  ) {
    return null;
  }

  try {
    const salt = Buffer.from(rawSalt, 'base64url');
    const derivedKey = Buffer.from(rawDerivedKey, 'base64url');

    if (salt.length < saltLength || derivedKey.length !== keyLength) {
      return null;
    }

    return {
      cost: parsedCost,
      blockSize: parsedBlockSize,
      parallelization: parsedParallelization,
      salt,
      derivedKey,
    };
  } catch {
    return null;
  }
}

function deriveKey(
  password: string,
  salt: Buffer,
  options: { readonly N: number; readonly r: number; readonly p: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      password,
      salt,
      keyLength,
      { ...options, maxmem: maxMemory },
      (error, derivedKey) => {
        if (error !== null) {
          reject(error);
          return;
        }

        resolve(derivedKey);
      },
    );
  });
}
