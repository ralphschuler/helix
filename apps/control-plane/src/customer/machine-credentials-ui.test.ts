import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  AgentCredentialManager,
  OneTimeCredentialNotice,
  ProjectApiKeyManager,
  requestBrowserApi,
} from './MachineCredentials.js';

describe('customer machine credential controls', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('renders labelled project-key and processor-agent forms without a secret in the initial document', () => {
    const apiKeyHtml = renderToStaticMarkup(createElement(ProjectApiKeyManager));
    const agentHtml = renderToStaticMarkup(createElement(AgentCredentialManager));

    expect(apiKeyHtml).toContain('id="project-api-key-manager"');
    expect(apiKeyHtml).toContain('for="project-api-key-name"');
    expect(apiKeyHtml).toContain('Select only the operations this client needs.');
    expect(apiKeyHtml).toContain('Create API key');
    expect(apiKeyHtml).not.toContain('New project API token');

    expect(agentHtml).toContain('id="processor-agent-manager"');
    expect(agentHtml).toContain('for="processor-agent-name"');
    expect(agentHtml).toContain('agents:register');
    expect(agentHtml).toContain('agents:claim');
    expect(agentHtml).toContain('Register agent');
    expect(agentHtml).not.toContain('New agent registration credential');
  });

  it('marks a freshly issued credential as shown once with an explicit dismissal', () => {
    const html = renderToStaticMarkup(createElement(OneTimeCredentialNotice, {
      id: 'new-credential',
      label: 'New credential',
      onDismiss: vi.fn(),
      value: 'prefix.secret-value',
    }));

    expect(html).toContain('Shown once');
    expect(html).toContain('Helix cannot recover it');
    expect(html).toContain('value="prefix.secret-value"');
    expect(html).toContain('I have copied it');
  });

  it('uses same-origin requests and attaches the readable CSRF cookie to mutations', async () => {
    const dom = new JSDOM('', { url: 'http://localhost/api-keys' });
    dom.window.document.cookie = 'helix_csrf=csrf-token-1; Path=/';
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ projectApiKeys: [] }))
      .mockResolvedValueOnce(Response.json({
        id: 'key-1',
        keyPrefix: 'hpx_prefix',
        token: 'hpx_prefix.secret',
      }, { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('fetch', fetchMock);

    try {
      await requestBrowserApi({
        method: 'GET',
        path: '/browser/api/v1/project-api-keys',
      });
      await requestBrowserApi({
        body: { name: 'Producer', permissions: ['jobs:create'] },
        method: 'POST',
        path: '/browser/api/v1/project-api-keys',
      });
      await requestBrowserApi({
        method: 'DELETE',
        path: '/browser/api/v1/project-api-keys/key-1',
      });

      expect(fetchMock).toHaveBeenNthCalledWith(1, '/browser/api/v1/project-api-keys', {
        credentials: 'same-origin',
        headers: {},
        method: 'GET',
      });
      expect(fetchMock).toHaveBeenNthCalledWith(2, '/browser/api/v1/project-api-keys', {
        body: JSON.stringify({ name: 'Producer', permissions: ['jobs:create'] }),
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': 'csrf-token-1',
        },
        method: 'POST',
      });
      expect(fetchMock).toHaveBeenNthCalledWith(
        3,
        '/browser/api/v1/project-api-keys/key-1',
        {
          credentials: 'same-origin',
          headers: { 'x-csrf-token': 'csrf-token-1' },
          method: 'DELETE',
        },
      );
    } finally {
      dom.window.close();
    }
  });
});
