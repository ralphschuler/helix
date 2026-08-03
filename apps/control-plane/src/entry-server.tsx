import { PassThrough, Readable } from 'node:stream';

import { QueryClient, dehydrate } from '@tanstack/react-query';
import type { DehydratedState } from '@tanstack/react-query';
import { renderToPipeableStream } from 'react-dom/server';

import { AdminApp } from './admin/App.js';
import { serializeDehydratedState } from './admin/dehydration.js';
import { createAdminRouter, type AdminRouter } from './admin/router.js';
import { CustomerApp } from './customer/App.js';
import { createCustomerRouter, type CustomerRouter } from './customer/router.js';
import type { CustomerWorkspaceIdentity } from './customer/queries.js';

const shellAbortAfterMs = 5_000;

export interface BrowserAssets {
  readonly moduleScriptUrl: string;
  readonly stylesheetUrls: readonly string[];
}

const developmentBrowserAssets: BrowserAssets = {
  moduleScriptUrl: '/src/entry-client.tsx',
  stylesheetUrls: [],
};

export async function renderCustomerDocumentStream(
  url: string,
  identity: CustomerWorkspaceIdentity,
  browserAssets: BrowserAssets = developmentBrowserAssets,
  scriptNonce?: string,
): Promise<ReadableStream<Uint8Array>> {
  const queryClient = createAdminQueryClient();
  const router = createCustomerRouter({ identity, queryClient, url });

  await router.load();

  const dehydratedState = dehydrate(queryClient);

  return renderReactDocumentToWebStream(
    <CustomerDocument
      dehydratedState={dehydratedState}
      queryClient={queryClient}
      router={router}
      serializedDehydratedState={serializeDehydratedState(dehydratedState)}
      browserAssets={browserAssets}
      scriptNonce={scriptNonce}
    />,
    scriptNonce,
  );
}

export async function renderAdminDocumentStream(
  url: string,
  browserAssets: BrowserAssets = developmentBrowserAssets,
  scriptNonce?: string,
): Promise<ReadableStream<Uint8Array>> {
  const queryClient = createAdminQueryClient();
  const router = createAdminRouter({ queryClient, url });

  await router.load();

  const dehydratedState = dehydrate(queryClient);

  return renderReactDocumentToWebStream(
    <AdminDocument
      dehydratedState={dehydratedState}
      queryClient={queryClient}
      router={router}
      serializedDehydratedState={serializeDehydratedState(dehydratedState)}
      browserAssets={browserAssets}
      scriptNonce={scriptNonce}
    />,
    scriptNonce,
  );
}

export function createAdminQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: 60_000,
      },
    },
  });
}

function CustomerDocument({
  browserAssets,
  dehydratedState,
  queryClient,
  router,
  scriptNonce,
  serializedDehydratedState,
}: {
  readonly browserAssets: BrowserAssets;
  readonly dehydratedState: DehydratedState;
  readonly queryClient: QueryClient;
  readonly router: CustomerRouter;
  readonly scriptNonce?: string | undefined;
  readonly serializedDehydratedState: string;
}): React.ReactElement {
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>Helix Control Plane</title>
        {browserAssets.stylesheetUrls.map((stylesheetUrl) => (
          <link key={stylesheetUrl} rel="stylesheet" href={stylesheetUrl} />
        ))}
      </head>
      <body>
        <div id="root">
          <CustomerApp
            dehydratedState={dehydratedState}
            queryClient={queryClient}
            router={router}
          />
        </div>
        <script
          nonce={scriptNonce}
          dangerouslySetInnerHTML={{
            __html: `window.__HELIX_DEHYDRATED_STATE__=${serializedDehydratedState};`,
          }}
        />
        <script nonce={scriptNonce} type="module" src={browserAssets.moduleScriptUrl} />
      </body>
    </html>
  );
}

function AdminDocument({
  browserAssets,
  dehydratedState,
  queryClient,
  router,
  scriptNonce,
  serializedDehydratedState,
}: {
  readonly browserAssets: BrowserAssets;
  readonly dehydratedState: DehydratedState;
  readonly queryClient: QueryClient;
  readonly router: AdminRouter;
  readonly scriptNonce?: string | undefined;
  readonly serializedDehydratedState: string;
}): React.ReactElement {
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>Helix Admin</title>
        {browserAssets.stylesheetUrls.map((stylesheetUrl) => (
          <link key={stylesheetUrl} rel="stylesheet" href={stylesheetUrl} />
        ))}
      </head>
      <body>
        <div id="root">
          <AdminApp
            dehydratedState={dehydratedState}
            queryClient={queryClient}
            router={router}
          />
        </div>
        <script
          nonce={scriptNonce}
          dangerouslySetInnerHTML={{
            __html: `window.__HELIX_DEHYDRATED_STATE__=${serializedDehydratedState};`,
          }}
        />
        <script nonce={scriptNonce} type="module" src={browserAssets.moduleScriptUrl} />
      </body>
    </html>
  );
}

function renderReactDocumentToWebStream(
  element: React.ReactElement,
  nonce?: string,
): Promise<ReadableStream<Uint8Array>> {
  return new Promise((resolve, reject) => {
    const stream = new PassThrough();
    const timeoutRef: { current?: NodeJS.Timeout } = {};
    let shellReady = false;

    const { abort, pipe } = renderToPipeableStream(element, {
      ...(nonce === undefined ? {} : { nonce }),
      onShellReady() {
        shellReady = true;
        if (timeoutRef.current !== undefined) {
          clearTimeout(timeoutRef.current);
        }
        stream.write('<!doctype html>');
        pipe(stream);
        resolve(Readable.toWeb(stream) as ReadableStream<Uint8Array>);
      },
      onShellError(error) {
        reject(error);
      },
      onError(error) {
        if (!shellReady) {
          reject(error);
        }
      },
    });

    timeoutRef.current = setTimeout(() => {
      abort();
      reject(new Error('Admin SSR shell render timed out.'));
    }, shellAbortAfterMs);
    timeoutRef.current.unref();
  });
}
