import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { loadProductionBrowserAssets } from './node.js';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { force: true, recursive: true }),
    ),
  );
});

describe('production browser assets', () => {
  it('resolves the hashed Vite entry and styles relative to the server bundle', async () => {
    const fixture = await createManifestFixture({
      'src/entry-client.tsx': {
        css: ['assets/entry-client-abc.css'],
        file: 'assets/entry-client-abc.js',
        isEntry: true,
      },
    });

    expect(loadProductionBrowserAssets(fixture.serverModuleUrl)).toEqual({
      clientDirectory: fixture.clientDirectory,
      moduleScriptUrl: '/assets/entry-client-abc.js',
      stylesheetUrls: ['/assets/entry-client-abc.css'],
    });
  });

  it('rejects manifest paths that could escape the public assets directory', async () => {
    const fixture = await createManifestFixture({
      'src/entry-client.tsx': {
        file: '../src/entry-client.tsx',
        isEntry: true,
      },
    });

    expect(() => loadProductionBrowserAssets(fixture.serverModuleUrl)).toThrow(
      'Unsafe production client asset path',
    );
  });
});

async function createManifestFixture(manifest: Record<string, unknown>): Promise<{
  readonly clientDirectory: string;
  readonly serverModuleUrl: string;
}> {
  const root = await mkdtemp(path.join(tmpdir(), 'helix-production-assets-'));
  temporaryDirectories.push(root);

  const clientDirectory = path.join(root, 'dist', 'client');
  const serverDirectory = path.join(root, 'dist', 'server');
  await mkdir(path.join(clientDirectory, '.vite'), { recursive: true });
  await mkdir(serverDirectory, { recursive: true });
  await writeFile(
    path.join(clientDirectory, '.vite', 'manifest.json'),
    JSON.stringify(manifest),
    'utf8',
  );

  return {
    clientDirectory,
    serverModuleUrl: pathToFileURL(path.join(serverDirectory, 'node.js')).href,
  };
}
