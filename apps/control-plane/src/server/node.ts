import { readFileSync } from 'node:fs';
import { hostname as systemHostname } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import type { ServerType } from '@hono/node-server';
import { sql } from 'kysely';

import { createHelixDatabase } from '../db/client.js';
import type { BrowserAssets } from '../entry-server.js';
import {
  createLocalBrowserAuthProvider,
  localSessionCookieName,
  secureLocalSessionCookieName,
} from '../features/auth/browser-auth.js';
import {
  createDatabaseLocalAuthService,
  useSecureAuthCookies,
} from '../features/auth/local-auth-environment.js';
import {
  AgentAuthService,
  KyselyAgentRepository,
} from '../features/agents/agent-auth.js';
import {
  KyselyProjectApiKeyRepository,
  ProjectApiKeyService,
} from '../features/iam/project-api-keys.js';
import {
  KyselyCustomRoleRepository,
  CustomRoleService,
} from '../features/iam/custom-roles.js';
import { KyselySecurityAuditSink } from '../features/iam/security-audit.js';
import { assertTokenSecretConfiguration } from '../features/iam/token-secrets.js';
import { KyselyJobRepository, JobService } from '../features/jobs/job-service.js';
import {
  KyselyProcessorRegistryRepository,
  ProcessorRegistryService,
} from '../features/processors/processor-registry.js';
import { KyselyRuntimeEventStoreProjection } from '../features/runtime/event-store.js';
import { KyselyWorkflowRepository, WorkflowService } from '../features/workflows/workflow-service.js';
import { KyselyScheduleRepository, ScheduleService } from '../features/schedules/schedule-service.js';
import {
  createScheduleTargetActivator,
  KyselyScheduleExecutionStore,
  runScheduleExecutorLoop,
  ScheduleExecutor,
} from '../features/schedules/schedule-executor.js';
import {
  createApiAuthProvider,
  createApp,
  type CreateAppOptions,
} from './app.js';
import { createKyselyRuntimeWorkerSupervisor } from './runtime-workers.js';

export interface StartServerInput {
  readonly port?: number;
  readonly hostname?: string;
  readonly appOptions?: CreateAppOptions;
  readonly productionAssets?: ProductionBrowserAssets;
  readonly manageProcessSignals?: boolean;
}

export interface ProductionBrowserAssets extends BrowserAssets {
  readonly clientDirectory: string;
}

interface DefaultRuntime {
  readonly appOptions: CreateAppOptions;
  start(): Promise<void>;
  close(): Promise<void>;
}

const clientManifestEntry = 'src/entry-client.tsx';

export function startServer(input: StartServerInput = {}): ServerType {
  const port = parsePort(input.port ?? process.env.PORT ?? '3000');
  const hostname = parseHostname(input.hostname ?? process.env.HELIX_HOST ?? '0.0.0.0');
  const productionAssets = input.productionAssets ?? loadProductionBrowserAssets();
  const runtime = input.appOptions === undefined
    ? createDefaultRuntime()
    : {
        appOptions: input.appOptions,
        async start() {
          return;
        },
        async close() {
          return;
        },
      };
  const app = createApp({
    ...runtime.appOptions,
    browserAssets: productionAssets,
  });
  const staticRoot = path.relative(process.cwd(), productionAssets.clientDirectory) || '.';

  app.use(
    '/assets/*',
    serveStatic({
      root: staticRoot,
      onFound(_filePath, context) {
        context.header('cache-control', 'public, max-age=31536000, immutable');
      },
    }),
  );

  const server = serve({
    fetch: app.fetch,
    hostname,
    port,
  }, ({ address }) => {
    process.stdout.write(`Helix control plane listening on ${String(address)}:${port}\n`);
  });

  void runtime.start().catch((error: unknown) => {
    process.stderr.write(`Helix runtime workers failed to start: ${formatError(error)}\n`);
    process.exitCode = 1;
    server.close((serverError) => {
      if (serverError !== undefined) {
        process.stderr.write(`Helix HTTP shutdown failed: ${formatError(serverError)}\n`);
      }
    });
    void runtime.close().catch((closeError: unknown) => {
      process.stderr.write(`Helix runtime shutdown failed: ${formatError(closeError)}\n`);
    });
  });

  if (input.manageProcessSignals === true) {
    installProcessSignalHandlers(server, runtime.close);
  }

  return server;
}

export function loadProductionBrowserAssets(
  serverModuleUrl = import.meta.url,
): ProductionBrowserAssets {
  const serverDirectory = path.dirname(fileURLToPath(serverModuleUrl));
  const clientDirectory = path.resolve(serverDirectory, '../client');
  const manifestPath = path.join(clientDirectory, '.vite', 'manifest.json');
  let manifest: unknown;

  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown;
  } catch (error) {
    throw new Error(
      `Cannot load the production client manifest at ${manifestPath}. Run "yarn build" before starting Helix.`,
      { cause: error },
    );
  }

  if (!isRecord(manifest)) {
    throw new Error(`Invalid Vite client manifest at ${manifestPath}: expected an object.`);
  }

  const entry = manifest[clientManifestEntry];

  if (!isRecord(entry) || typeof entry.file !== 'string') {
    throw new Error(
      `Invalid Vite client manifest at ${manifestPath}: missing ${clientManifestEntry}.`,
    );
  }

  const stylesheetUrls = entry.css === undefined
    ? []
    : Array.isArray(entry.css) && entry.css.every((value) => typeof value === 'string')
      ? entry.css.map(toPublicAssetUrl)
      : null;

  if (stylesheetUrls === null) {
    throw new Error(`Invalid Vite client manifest at ${manifestPath}: entry CSS must be a string array.`);
  }

  return {
    clientDirectory,
    moduleScriptUrl: toPublicAssetUrl(entry.file),
    stylesheetUrls,
  };
}

function createDefaultRuntime(): DefaultRuntime {
  assertTokenSecretConfiguration();
  const db = createHelixDatabase();
  const localAuthService = createDatabaseLocalAuthService(db);
  const secureBrowserCookies = useSecureAuthCookies();
  const browserAuthProvider = createLocalBrowserAuthProvider({
    authService: localAuthService,
    sessionCookieName: secureBrowserCookies
      ? secureLocalSessionCookieName
      : localSessionCookieName,
  });
  const auditSink = new KyselySecurityAuditSink(db);
  const projectApiKeyService = new ProjectApiKeyService({
    auditSink,
    repository: new KyselyProjectApiKeyRepository(db),
  });
  const agentAuthService = new AgentAuthService({
    auditSink,
    repository: new KyselyAgentRepository(db),
  });

  const processorRepository = new KyselyProcessorRegistryRepository(db);

  const runtimeServices: { jobService?: JobService } = {};
  const workflowService = new WorkflowService({
    auditSink,
    jobActivator: async ({ idempotencyKey, request, scope }) => {
      if (runtimeServices.jobService === undefined) {
        throw new Error('Job service is not configured.');
      }

      return runtimeServices.jobService.createJob(
        {
          tenantId: scope.tenantId,
          projectId: scope.projectId,
          principal: { type: 'service', id: 'workflow-runtime' },
          permissions: ['jobs:create'],
        },
        { ...scope, idempotencyKey, request },
      );
    },
    repository: new KyselyWorkflowRepository(db),
  });
  const jobService = new JobService({
    onJobCompleted: async (job) => {
      await workflowService.completeBoundJob(
        {
          tenantId: job.tenantId,
          projectId: job.projectId,
          principal: { type: 'service', id: 'workflow-runtime' },
          permissions: ['workflows:start'],
        },
        {
          tenantId: job.tenantId,
          projectId: job.projectId,
          jobId: job.id,
        },
      );
    },
    onJobCompletionError(error, job) {
      process.stderr.write(
        `Helix workflow completion projection error tenant=${job.tenantId} project=${job.projectId} job=${job.id}: ${formatError(error)}\n`,
      );
    },
    processorRepository,
    repository: new KyselyJobRepository(db),
  });
  runtimeServices.jobService = jobService;
  const runtimeWorkers = createKyselyRuntimeWorkerSupervisor({
    db,
    jobService,
    workflowService,
    onError({ error, scope, worker }) {
      const scopeLabel = scope === undefined
        ? ''
        : ` tenant=${scope.tenantId} project=${scope.projectId}`;
      process.stderr.write(
        `Helix ${worker} worker error${scopeLabel}: ${formatError(error)}\n`,
      );
    },
  });
  const schedulerAbort = new AbortController();
  const scheduleExecutor = new ScheduleExecutor({
    store: new KyselyScheduleExecutionStore(db),
    activateTarget: createScheduleTargetActivator({ jobService, workflowService }),
    claimOwner: `scheduler:${systemHostname()}:${process.pid}`,
    onError(error, context) {
      process.stderr.write(
        `Helix scheduler ${context.phase} error tenant=${context.tenantId} project=${context.projectId} schedule=${context.scheduleId}${context.fireId === undefined ? '' : ` fire=${context.fireId}`}: ${formatError(error)}\n`,
      );
    },
  });
  let scheduleLoop: Promise<void> | undefined;
  let shutdownPromise: Promise<void> | undefined;

  async function shutDownRuntime(): Promise<void> {
    schedulerAbort.abort();
    try {
      await scheduleLoop;
    } finally {
      try {
        await runtimeWorkers.stop();
      } finally {
        await db.destroy();
      }
    }
  }

  return {
    appOptions: {
      allowedBrowserOrigins: parseAllowedBrowserOrigins(process.env.HELIX_ALLOWED_ORIGINS),
      apiAuthProvider: createApiAuthProvider({
        projectApiKeyAuthenticator: projectApiKeyService,
        agentTokenAuthenticator: agentAuthService,
      }),
      agentAuthService,
      browserAuthProvider,
      customRoleService: new CustomRoleService({
        auditSink,
        repository: new KyselyCustomRoleRepository(db),
      }),
      jobService,
      localAuthService,
      scheduleService: new ScheduleService({
        auditSink,
        repository: new KyselyScheduleRepository(db),
      }),
      processorRegistryService: new ProcessorRegistryService({
        auditSink,
        repository: processorRepository,
      }),
      projectApiKeyService,
      readinessCheck: async () => {
        await sql`select 1`.execute(db);
      },
      runtimeEventStore: new KyselyRuntimeEventStoreProjection(db),
      securityAuditSink: auditSink,
      secureBrowserCookies,
      workflowService,
    },
    async start() {
      await runtimeWorkers.start();
      scheduleLoop = runScheduleExecutorLoop(scheduleExecutor, {
        signal: schedulerAbort.signal,
        onError(error) {
          process.stderr.write(`Helix scheduler loop error: ${formatError(error)}\n`);
        },
      });
    },
    async close() {
      shutdownPromise ??= shutDownRuntime();
      await shutdownPromise;
    },
  };
}

function toPublicAssetUrl(assetPath: string): string {
  const normalizedPath = assetPath.replaceAll('\\', '/');
  const segments = normalizedPath.split('/');

  if (
    !normalizedPath.startsWith('assets/') ||
    normalizedPath.startsWith('/') ||
    segments.some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    throw new Error(`Unsafe production client asset path in Vite manifest: ${assetPath}`);
  }

  return `/${normalizedPath}`;
}

function parseAllowedBrowserOrigins(value: string | undefined): readonly string[] {
  if (value === undefined || value.trim() === '') {
    return [];
  }

  return value.split(',').map((rawOrigin) => {
    const origin = rawOrigin.trim();
    let url: URL;

    try {
      url = new URL(origin);
    } catch (error) {
      throw new Error(`Invalid origin in HELIX_ALLOWED_ORIGINS: ${origin}`, { cause: error });
    }

    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== origin) {
      throw new Error(
        `Invalid origin in HELIX_ALLOWED_ORIGINS: ${origin}. Use an HTTP(S) origin without a path or trailing slash.`,
      );
    }

    return origin;
  });
}

function parsePort(value: number | string): number {
  const port = typeof value === 'number' ? value : Number(value);

  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`Invalid PORT value: ${String(value)}`);
  }

  return port;
}

function parseHostname(value: string): string {
  const hostname = value.trim();

  if (hostname === '') {
    throw new Error('HELIX_HOST must not be empty.');
  }

  return hostname;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function installProcessSignalHandlers(
  server: ServerType,
  closeRuntime: () => Promise<void>,
): void {
  let shutdownStarted = false;

  const shutdown = (signal: NodeJS.Signals) => {
    if (shutdownStarted) {
      return;
    }

    shutdownStarted = true;
    process.stdout.write(`Received ${signal}; shutting down Helix control plane\n`);
    server.close((serverError) => {
      if (serverError !== undefined) {
        process.stderr.write(`Helix HTTP shutdown failed: ${formatError(serverError)}\n`);
        process.exitCode = 1;
      }
    });
    void closeRuntime().catch((error: unknown) => {
      process.stderr.write(`Helix runtime shutdown failed: ${formatError(error)}\n`);
      process.exitCode = 1;
    });
  };

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.stack ?? error.message : String(error);
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  process.env.NODE_ENV ??= 'production';
  startServer({ manageProcessSignals: true });
}
