import type { LocalAuthService } from './local-auth-service.js';

export const mockBrowserSessionHeader = 'x-helix-mock-session';
export const csrfHeaderName = 'x-csrf-token';
export const csrfCookieName = 'helix_csrf';
export const localSessionCookieName = 'helix_session';
export const secureLocalSessionCookieName = '__Host-helix_session';

const defaultMockSessionId = 'dev-session';

export interface BrowserAuthPrincipal {
  readonly type: 'user';
  readonly id: string;
}

export interface BrowserAuthContext {
  readonly tenantId: string;
  readonly projectId: string;
  readonly organizationId: string;
  readonly memberId: string;
  readonly sessionId: string;
  readonly principal: BrowserAuthPrincipal;
  readonly permissions: readonly string[];
  readonly email?: string;
  readonly displayName?: string;
  readonly verifyCsrfToken?: (token: string) => boolean;
}

export interface BrowserAuthRequest {
  readonly headers: Headers;
  readonly method: string;
  readonly url: URL;
}

export interface BrowserAuthProvider {
  authenticate(request: BrowserAuthRequest): Promise<BrowserAuthContext | null>;
}

export interface MockBrowserAuthProviderOptions {
  readonly sessions?: Readonly<Record<string, BrowserAuthContext>>;
}

export type BrowserAuthEnvironment = Readonly<Record<string, string | undefined>>;

export function createDefaultBrowserAuthProvider(
  environment: BrowserAuthEnvironment,
): BrowserAuthProvider {
  if (environment.NODE_ENV !== 'test') {
    throw new BrowserAuthConfigurationError(
      'A browserAuthProvider must be configured explicitly outside tests.',
    );
  }

  return createMockBrowserAuthProvider();
}

export function createMockBrowserAuthProvider(
  options: MockBrowserAuthProviderOptions = {},
): BrowserAuthProvider {
  const sessions = new Map(
    Object.entries(options.sessions ?? { [defaultMockSessionId]: defaultMockAuthContext }),
  );

  return {
    async authenticate(request) {
      const sessionId = request.headers.get(mockBrowserSessionHeader);

      if (sessionId === null) {
        return null;
      }

      return sessions.get(sessionId) ?? null;
    },
  };
}

export const defaultMockAuthContext: BrowserAuthContext = {
  tenantId: '01890f42-98c4-7cc3-aa5e-0c567f1d3a79',
  projectId: '01890f42-98c4-7cc3-aa5e-0c567f1d3a7a',
  organizationId: 'local-org-dev',
  memberId: 'local-user-dev',
  sessionId: defaultMockSessionId,
  principal: {
    type: 'user',
    id: 'local-user-dev',
  },
  permissions: ['admin:read', 'project:read'],
};

export interface LocalBrowserAuthProviderOptions {
  readonly authService: LocalAuthService;
  readonly sessionCookieName?: string;
}

export class BrowserAuthConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BrowserAuthConfigurationError';
  }
}

export function createLocalBrowserAuthProvider(
  options: LocalBrowserAuthProviderOptions,
): BrowserAuthProvider {
  const sessionCookieName = options.sessionCookieName ?? localSessionCookieName;

  return {
    async authenticate(request) {
      const sessionToken = getCookieValue(request.headers, sessionCookieName);

      if (sessionToken === null) {
        return null;
      }

      const identity = await options.authService.authenticateSessionToken(sessionToken);

      if (identity === null) {
        return null;
      }

      return {
        tenantId: identity.tenantId,
        projectId: identity.projectId,
        organizationId: identity.organizationId,
        memberId: identity.userId,
        sessionId: identity.sessionId,
        principal: {
          type: 'user',
          id: identity.userId,
        },
        permissions: identity.permissions,
        email: identity.email,
        displayName: identity.displayName,
        verifyCsrfToken: (token) => options.authService.verifyCsrfToken(identity, token),
      };
    },
  };
}

export function hasValidCsrfToken(
  headers: Headers,
  authContext?: BrowserAuthContext,
): boolean {
  const headerToken = headers.get(csrfHeaderName)?.trim();
  const cookieToken = getCookieValue(headers, csrfCookieName)?.trim();

  return (
    headerToken !== undefined &&
    cookieToken !== undefined &&
    headerToken.length > 0 &&
    headerToken === cookieToken &&
    (authContext?.verifyCsrfToken?.(headerToken) ?? true)
  );
}

export function getCookieValue(headers: Headers, name: string): string | null {
  const cookieHeader = headers.get('cookie');

  if (cookieHeader === null) {
    return null;
  }

  for (const part of cookieHeader.split(';')) {
    const [rawName, ...rawValue] = part.split('=');

    if (rawName?.trim() === name) {
      return rawValue.join('=').trim();
    }
  }

  return null;
}
