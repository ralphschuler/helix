import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  LocalUserAdminRequestError,
  createLocalUser,
  disableLocalUser,
  listLocalUsers,
  type CreateLocalUserRequest,
  type LocalUserSummary,
} from './LocalUserManager.js';

const user: LocalUserSummary = {
  id: '01890f42-98c4-7cc3-aa5e-0c567f1d3a80',
  email: 'operator@example.com',
  displayName: 'Operator',
  disabledAt: null,
  createdAt: '2026-08-03T08:00:00.000Z',
  updatedAt: '2026-08-03T08:00:00.000Z',
};

describe('local user admin client', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('loads redacted local user summaries with same-origin credentials', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ users: [user] }));

    await expect(listLocalUsers(fetchMock)).resolves.toEqual([user]);
    expect(fetchMock).toHaveBeenCalledWith('/admin/api/v1/users', {
      credentials: 'same-origin',
    });
  });

  it('creates a user with the readable CSRF cookie and does not expose the password in the result', async () => {
    const dom = new JSDOM('', { url: 'http://localhost/admin/users-rbac' });
    dom.window.document.cookie = 'helix_csrf=csrf-token-1; Path=/';
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({ user }, { status: 201 }),
    );
    const request: CreateLocalUserRequest = {
      email: user.email,
      displayName: user.displayName,
      password: 'a one-time password with enough entropy',
      permissions: ['project:read', 'jobs:read'],
    };
    vi.stubGlobal('document', dom.window.document);

    try {
      const result = await createLocalUser(request, fetchMock);

      expect(fetchMock).toHaveBeenCalledWith('/admin/api/v1/users', {
        body: JSON.stringify(request),
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': 'csrf-token-1',
        },
        method: 'POST',
      });
      expect(result).toEqual(user);
      expect(JSON.stringify(result)).not.toContain(request.password);
    } finally {
      dom.window.close();
    }
  });

  it('disables the selected user with CSRF protection', async () => {
    const dom = new JSDOM('', { url: 'http://localhost/admin/users-rbac' });
    dom.window.document.cookie = 'helix_csrf=csrf-token-2; Path=/';
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('document', dom.window.document);

    try {
      await expect(disableLocalUser(user.id, fetchMock)).resolves.toBeUndefined();
      expect(fetchMock).toHaveBeenCalledWith(
        `/admin/api/v1/users/${user.id}`,
        {
          credentials: 'same-origin',
          headers: {
            'content-type': 'application/json',
            'x-csrf-token': 'csrf-token-2',
          },
          method: 'DELETE',
        },
      );
    } finally {
      dom.window.close();
    }
  });

  it('keeps failed create responses status-only and never logs a submitted password', async () => {
    const password = 'another one-time password with enough entropy';
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({ error: 'local_user_already_exists' }, { status: 409 }),
    );
    const errorSpy = vi.spyOn(globalThis.console, 'error');
    const request: CreateLocalUserRequest = {
      email: user.email,
      displayName: user.displayName,
      password,
      permissions: ['project:read'],
    };

    const requestPromise = createLocalUser(request, fetchMock);

    await expect(requestPromise).rejects.toBeInstanceOf(LocalUserAdminRequestError);
    await requestPromise.catch((error: unknown) => {
      expect(error).toMatchObject({ status: 409 });
      expect(error instanceof Error ? error.message : String(error)).not.toContain(password);
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });
});
