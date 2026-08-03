import { createHmac, pbkdf2, randomBytes, timingSafeEqual } from 'node:crypto';

const ephemeralDevelopmentTokenSecretPepper = randomBytes(32);
const tokenSecretHmacPrefix = 'hmac-sha256:';
const tokenSecretHmacDomain = 'helix:machine-credential:v1\0';
const tokenSecretHmacPattern = /^hmac-sha256:([a-f0-9]{64})$/u;
const legacyTokenSecretHashPattern = /^[a-f0-9]{64}$/u;
const TOKEN_SECRET_PBKDF2_ITERATIONS = 210_000;
const TOKEN_SECRET_PBKDF2_KEYLEN = 32;
const TOKEN_SECRET_PBKDF2_DIGEST = 'sha256';
const maximumConcurrentLegacyTokenVerifications = 2;
let activeLegacyTokenVerifications = 0;

export function hashTokenSecret(
  value: string,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const digest = createHmac('sha256', resolveTokenSecretPepper(environment))
    .update(tokenSecretHmacDomain, 'utf8')
    .update(value, 'utf8')
    .digest('hex');
  return `${tokenSecretHmacPrefix}${digest}`;
}

export async function verifyTokenSecret(
  storedHash: string,
  presentedSecret: string,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): Promise<boolean> {
  const hmacMatch = tokenSecretHmacPattern.exec(storedHash);

  if (hmacMatch !== null) {
    const storedDigest = hmacMatch[1];
    const presentedHash = hashTokenSecret(presentedSecret, environment);
    const presentedDigest = tokenSecretHmacPattern.exec(presentedHash)?.[1];
    return storedDigest !== undefined &&
      presentedDigest !== undefined &&
      timingSafeEqualHex(storedDigest, presentedDigest);
  }

  if (!legacyTokenSecretHashPattern.test(storedHash)) {
    return false;
  }

  if (activeLegacyTokenVerifications >= maximumConcurrentLegacyTokenVerifications) {
    return false;
  }

  activeLegacyTokenVerifications += 1;

  try {
    return timingSafeEqualHex(
      storedHash,
      await deriveLegacyTokenSecretHash(presentedSecret, environment),
    );
  } finally {
    activeLegacyTokenVerifications -= 1;
  }
}

function deriveLegacyTokenSecretHash(
  value: string,
  environment: Readonly<Record<string, string | undefined>>,
): Promise<string> {
  return new Promise((resolve, reject) => {
    pbkdf2(
      value,
      resolveTokenSecretPepper(environment),
      TOKEN_SECRET_PBKDF2_ITERATIONS,
      TOKEN_SECRET_PBKDF2_KEYLEN,
      TOKEN_SECRET_PBKDF2_DIGEST,
      (error, derivedKey) => {
        if (error) {
          reject(error);
          return;
        }

        resolve(derivedKey.toString('hex'));
      },
    );
  });
}

export function assertTokenSecretConfiguration(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): void {
  resolveTokenSecretPepper(environment);
}

export function timingSafeEqualHex(left: string, right: string): boolean {
  if (left.length !== right.length) {
    return false;
  }

  const leftBuffer = Buffer.from(left, 'hex');
  const rightBuffer = Buffer.from(right, 'hex');

  if (leftBuffer.length !== rightBuffer.length) {
    return false;
  }

  return timingSafeEqual(leftBuffer, rightBuffer);
}

export function randomSecretPart(byteLength = 32): string {
  return randomBytes(byteLength).toString('base64url');
}

export function randomUuidV7LikeId(now: Date = new Date()): string {
  const bytes = randomBytes(16);
  let timestampMillis = BigInt(now.getTime());

  for (let index = 5; index >= 0; index -= 1) {
    bytes.writeUInt8(Number(timestampMillis & 0xffn), index);
    timestampMillis >>= 8n;
  }

  bytes.writeUInt8((bytes.readUInt8(6) & 0x0f) | 0x70, 6);
  bytes.writeUInt8((bytes.readUInt8(8) & 0x3f) | 0x80, 8);

  const hex = bytes.toString('hex');

  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

export function parseDottedSecret(
  presentedSecret: string,
  expectedPrefixStart: string,
): { readonly publicPrefix: string; readonly fullSecret: string } | null {
  const parts = presentedSecret.split('.');

  if (parts.length !== 2) {
    return null;
  }

  const [publicPrefix, secretPart] = parts;

  if (
    publicPrefix === undefined ||
    secretPart === undefined ||
    !publicPrefix.startsWith(expectedPrefixStart) ||
    secretPart.length === 0
  ) {
    return null;
  }

  return {
    publicPrefix,
    fullSecret: presentedSecret,
  };
}

function resolveTokenSecretPepper(
  environment: Readonly<Record<string, string | undefined>>,
): string | Buffer {
  const configured = environment.HELIX_TOKEN_SECRET_PEPPER ?? environment.TOKEN_SECRET_PEPPER;

  if (
    configured !== undefined &&
    Buffer.byteLength(configured, 'utf8') >= 32 &&
    !configured.startsWith('replace-with-')
  ) {
    return configured;
  }

  if (environment.NODE_ENV === 'production') {
    throw new Error(
      'HELIX_TOKEN_SECRET_PEPPER must contain at least 32 non-placeholder bytes in production.',
    );
  }

  return ephemeralDevelopmentTokenSecretPepper;
}
