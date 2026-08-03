import { randomBytes } from 'node:crypto';

import {
  csrfCookieName,
  getCookieValue,
  localSessionCookieName,
  secureLocalSessionCookieName,
} from './browser-auth.js';
import type { LocalAuthService } from './local-auth-service.js';

const loginCsrfCookieName = 'helix_login_csrf';
const defaultMaximumAttempts = 5;
const defaultAttemptWindowMillis = 15 * 60 * 1000;
const defaultMaximumTrackedIdentities = 10_000;
const defaultMaximumConcurrentVerifications = 4;

export interface LocalAuthHttpControllerOptions {
  readonly authService: LocalAuthService;
  readonly secureCookies: boolean;
  readonly allowedOrigins?: readonly string[];
  readonly now?: () => Date;
  readonly generateToken?: () => string;
  readonly maximumAttempts?: number;
  readonly attemptWindowMillis?: number;
  readonly maximumTrackedIdentities?: number;
  readonly maximumConcurrentVerifications?: number;
}

export class LocalAuthHttpController {
  readonly sessionCookieName: string;

  private readonly authService: LocalAuthService;
  private readonly secureCookies: boolean;
  private readonly allowedOrigins: readonly string[];
  private readonly now: () => Date;
  private readonly generateToken: () => string;
  private readonly limiter: LoginAttemptLimiter;
  private readonly maximumConcurrentVerifications: number;
  private activeVerifications = 0;

  constructor(options: LocalAuthHttpControllerOptions) {
    this.authService = options.authService;
    this.secureCookies = options.secureCookies;
    this.allowedOrigins = options.allowedOrigins ?? [];
    this.now = options.now ?? (() => new Date());
    this.generateToken = options.generateToken ?? (() => randomBytes(32).toString('base64url'));
    this.sessionCookieName = options.secureCookies
      ? secureLocalSessionCookieName
      : localSessionCookieName;
    this.maximumConcurrentVerifications = Math.max(
      1,
      options.maximumConcurrentVerifications ?? defaultMaximumConcurrentVerifications,
    );
    this.limiter = new LoginAttemptLimiter({
      attemptWindowMillis: options.attemptWindowMillis ?? defaultAttemptWindowMillis,
      maximumAttempts: options.maximumAttempts ?? defaultMaximumAttempts,
      maximumTrackedIdentities: Math.max(
        1,
        options.maximumTrackedIdentities ?? defaultMaximumTrackedIdentities,
      ),
      now: this.now,
    });
  }

  renderLogin(request: Request): Response {
    const csrfToken = this.generateToken();
    const returnTo = sanitizeReturnTo(new URL(request.url).searchParams.get('next'));
    return this.loginPageResponse({ csrfToken, returnTo, status: 200 });
  }

  async login(request: Request): Promise<Response> {
    if (!this.isAllowedOrigin(request)) {
      return jsonError('browser_origin_not_allowed', 403);
    }

    let body: FormData;

    try {
      body = await request.formData();
    } catch {
      return jsonError('invalid_login_request', 400);
    }

    const email = readFormString(body, 'email');
    const password = readFormString(body, 'password');
    const submittedCsrf = readFormString(body, 'csrfToken');
    const cookieCsrf = getCookieValue(request.headers, loginCsrfCookieName);
    const returnTo = sanitizeReturnTo(readFormString(body, 'next'));

    if (
      email === null ||
      password === null ||
      submittedCsrf === null ||
      cookieCsrf === null ||
      !safeTokenEqual(submittedCsrf, cookieCsrf)
    ) {
      return this.loginPageResponse({
        csrfToken: this.generateToken(),
        error: 'The login request expired. Please try again.',
        returnTo,
        status: 400,
      });
    }

    const limiterKey = email.trim().toLocaleLowerCase('en-US').slice(0, 320);
    const retryAfterSeconds = this.limiter.retryAfterSeconds(limiterKey);

    if (retryAfterSeconds !== null) {
      const response = this.loginPageResponse({
        csrfToken: this.generateToken(),
        error: 'Too many sign-in attempts. Please wait and try again.',
        returnTo,
        status: 429,
      });
      response.headers.set('retry-after', String(retryAfterSeconds));
      return response;
    }

    if (this.activeVerifications >= this.maximumConcurrentVerifications) {
      const response = this.loginPageResponse({
        csrfToken: this.generateToken(),
        error: 'Sign-in is temporarily busy. Please try again.',
        returnTo,
        status: 429,
      });
      response.headers.set('retry-after', '1');
      return response;
    }

    this.activeVerifications += 1;
    let result: Awaited<ReturnType<LocalAuthService['login']>>;

    try {
      result = await this.authService.login(email, password);
    } finally {
      this.activeVerifications -= 1;
    }

    if (result === null) {
      this.limiter.recordFailure(limiterKey);
      return this.loginPageResponse({
        csrfToken: this.generateToken(),
        error: 'Email or password is incorrect.',
        returnTo,
        status: 401,
      });
    }

    this.limiter.clear(limiterKey);
    const maxAge = Math.max(
      0,
      Math.floor((result.absoluteExpiresAt.getTime() - this.now().getTime()) / 1000),
    );
    const headers = new Headers({
      'cache-control': 'no-store',
      location: returnTo,
    });
    headers.append(
      'set-cookie',
      serializeCookie(this.sessionCookieName, result.sessionToken, {
        httpOnly: true,
        maxAge,
        secure: this.secureCookies,
      }),
    );
    headers.append(
      'set-cookie',
      serializeCookie(csrfCookieName, result.csrfToken, {
        httpOnly: false,
        maxAge,
        secure: this.secureCookies,
      }),
    );
    headers.append(
      'set-cookie',
      serializeCookie(loginCsrfCookieName, '', {
        httpOnly: true,
        maxAge: 0,
        secure: this.secureCookies,
      }),
    );
    return new Response(null, { headers, status: 303 });
  }

  async logout(request: Request): Promise<Response> {
    const sessionToken = getCookieValue(request.headers, this.sessionCookieName);

    if (sessionToken !== null) {
      await this.authService.logout(sessionToken);
    }

    const headers = new Headers({
      'cache-control': 'no-store',
      location: '/login',
    });
    headers.append(
      'set-cookie',
      serializeCookie(this.sessionCookieName, '', {
        httpOnly: true,
        maxAge: 0,
        secure: this.secureCookies,
      }),
    );
    headers.append(
      'set-cookie',
      serializeCookie(csrfCookieName, '', {
        httpOnly: false,
        maxAge: 0,
        secure: this.secureCookies,
      }),
    );
    return new Response(null, { headers, status: 303 });
  }

  private isAllowedOrigin(request: Request): boolean {
    const origin = request.headers.get('origin');

    if (origin === null) {
      return true;
    }

    return origin === new URL(request.url).origin || this.allowedOrigins.includes(origin);
  }

  private loginPageResponse(input: {
    readonly csrfToken: string;
    readonly error?: string;
    readonly returnTo: string;
    readonly status: number;
  }): Response {
    const headers = new Headers({
      'cache-control': 'no-store',
      'content-security-policy':
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      'content-type': 'text/html; charset=utf-8',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    });
    headers.append(
      'set-cookie',
      serializeCookie(loginCsrfCookieName, input.csrfToken, {
        httpOnly: true,
        maxAge: Math.ceil(defaultAttemptWindowMillis / 1000),
        secure: this.secureCookies,
      }),
    );

    return new Response(
      renderLoginPage({
        csrfToken: input.csrfToken,
        ...(input.error === undefined ? {} : { error: input.error }),
        returnTo: input.returnTo,
      }),
      { headers, status: input.status },
    );
  }
}

function renderLoginPage(input: {
  readonly csrfToken: string;
  readonly error?: string;
  readonly returnTo: string;
}): string {
  const error = input.error
    ? `<p class="error" role="alert">${escapeHtml(input.error)}</p>`
    : '';

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Sign in · Helix</title>
    <style>
      :root { color-scheme: dark; font-family: Inter, ui-sans-serif, system-ui, sans-serif; background: #080b12; color: #f5f7fb; }
      * { box-sizing: border-box; }
      body { min-height: 100vh; margin: 0; display: grid; place-items: center; background: radial-gradient(circle at top, #16213a, #080b12 52%); }
      main { width: min(92vw, 420px); padding: 2rem; border: 1px solid #2a3550; border-radius: 18px; background: rgba(13, 18, 30, .94); box-shadow: 0 24px 80px #0008; }
      .mark { display: inline-grid; place-items: center; width: 44px; height: 44px; border-radius: 12px; background: #6f7cff; font-weight: 800; }
      h1 { margin: 1.25rem 0 .35rem; font-size: 1.75rem; }
      p { color: #aeb8cf; line-height: 1.5; }
      label { display: grid; gap: .45rem; margin-top: 1rem; color: #dbe2f2; font-weight: 600; }
      input { width: 100%; border: 1px solid #374462; border-radius: 10px; padding: .8rem .9rem; background: #090e18; color: inherit; font: inherit; }
      input:focus { outline: 2px solid #7d89ff; outline-offset: 2px; }
      button { width: 100%; margin-top: 1.35rem; border: 0; border-radius: 10px; padding: .85rem 1rem; background: #7180ff; color: white; font: inherit; font-weight: 750; cursor: pointer; }
      .error { padding: .75rem; border: 1px solid #8e4050; border-radius: 10px; background: #411d27; color: #ffdbe2; }
      small { display: block; margin-top: 1rem; color: #7f8ba5; }
    </style>
  </head>
  <body>
    <main>
      <span class="mark" aria-hidden="true">H</span>
      <h1>Sign in to Helix</h1>
      <p>Use the local account created during self-hosted setup.</p>
      ${error}
      <form method="post" action="/auth/login">
        <input type="hidden" name="csrfToken" value="${escapeHtml(input.csrfToken)}">
        <input type="hidden" name="next" value="${escapeHtml(input.returnTo)}">
        <label>Email<input name="email" type="email" autocomplete="username" required autofocus></label>
        <label>Password<input name="password" type="password" autocomplete="current-password" required></label>
        <button type="submit">Sign in</button>
      </form>
      <small>Accounts are managed by this Helix installation.</small>
    </main>
  </body>
</html>`;
}

function sanitizeReturnTo(value: string | null): string {
  if (value === null || !value.startsWith('/') || value.startsWith('//')) {
    return '/';
  }

  try {
    const parsed = new URL(value, 'http://helix.local');
    return parsed.origin === 'http://helix.local'
      ? `${parsed.pathname}${parsed.search}${parsed.hash}`
      : '/';
  } catch {
    return '/';
  }
}

function readFormString(body: FormData, name: string): string | null {
  const value = body.get(name);
  return typeof value === 'string' ? value : null;
}

function safeTokenEqual(left: string, right: string): boolean {
  if (left.length !== right.length || left.length === 0 || left.length > 512) {
    return false;
  }

  let difference = 0;

  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }

  return difference === 0;
}

function serializeCookie(
  name: string,
  value: string,
  options: {
    readonly httpOnly: boolean;
    readonly maxAge: number;
    readonly secure: boolean;
  },
): string {
  const attributes = [
    `${name}=${value}`,
    'Path=/',
    `Max-Age=${Math.max(0, Math.floor(options.maxAge))}`,
    'SameSite=Lax',
  ];

  if (options.httpOnly) {
    attributes.push('HttpOnly');
  }

  if (options.secure) {
    attributes.push('Secure');
  }

  return attributes.join('; ');
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function jsonError(error: string, status: number): Response {
  return Response.json(
    { error },
    {
      headers: { 'cache-control': 'no-store' },
      status,
    },
  );
}

class LoginAttemptLimiter {
  private readonly attempts = new Map<string, number[]>();

  constructor(
    private readonly options: {
      readonly attemptWindowMillis: number;
      readonly maximumAttempts: number;
      readonly maximumTrackedIdentities: number;
      readonly now: () => Date;
    },
  ) {}

  retryAfterSeconds(key: string): number | null {
    const attempts = this.activeAttempts(key);

    if (attempts.length < this.options.maximumAttempts) {
      return null;
    }

    const oldestAttempt = attempts[0];

    if (oldestAttempt === undefined) {
      return null;
    }

    return Math.max(
      1,
      Math.ceil(
        (oldestAttempt + this.options.attemptWindowMillis - this.options.now().getTime()) /
          1000,
      ),
    );
  }

  recordFailure(key: string): void {
    if (!this.attempts.has(key) && this.attempts.size >= this.options.maximumTrackedIdentities) {
      this.pruneExpired();

      while (this.attempts.size >= this.options.maximumTrackedIdentities) {
        const oldestKey = this.attempts.keys().next().value as string | undefined;

        if (oldestKey === undefined) {
          break;
        }

        this.attempts.delete(oldestKey);
      }
    }

    const attempts = this.activeAttempts(key);
    attempts.push(this.options.now().getTime());
    this.attempts.set(key, attempts);
  }

  clear(key: string): void {
    this.attempts.delete(key);
  }

  private activeAttempts(key: string): number[] {
    const threshold = this.options.now().getTime() - this.options.attemptWindowMillis;
    const active = (this.attempts.get(key) ?? []).filter((attempt) => attempt > threshold);

    if (active.length === 0) {
      this.attempts.delete(key);
    } else {
      this.attempts.set(key, active);
    }

    return active;
  }

  private pruneExpired(): void {
    for (const key of this.attempts.keys()) {
      this.activeAttempts(key);
    }
  }
}
