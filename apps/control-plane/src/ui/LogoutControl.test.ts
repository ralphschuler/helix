import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { submitBrowserLogout } from './LogoutControl.js';

describe('browser logout control', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('posts the readable session CSRF cookie to the local logout endpoint', async () => {
    const dom = new JSDOM('', { url: 'http://localhost/' });
    dom.window.document.cookie = 'helix_csrf=csrf-token-1; Path=/';
    const response = new Response(null, { status: 204 });
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('fetch', fetchMock);

    try {
      await expect(submitBrowserLogout()).resolves.toBe(response);
      expect(fetchMock).toHaveBeenCalledWith('/auth/logout', {
        credentials: 'same-origin',
        headers: {
          'x-csrf-token': 'csrf-token-1',
        },
        method: 'POST',
      });
    } finally {
      dom.window.close();
    }
  });
});
