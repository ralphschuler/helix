import { randomBytes } from 'node:crypto';

import { Hono } from 'hono';
import type { Context, MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import {
  claimJobRequestSchema,
  completeJobAttemptRequestSchema,
  createJobRequestSchema,
  createWorkflowRequestSchema,
  completeWorkflowApprovalRequestSchema,
  createScheduleRequestSchema,
  deliverWorkflowSignalRequestSchema,
  exchangeAgentRegistrationCredentialRequestSchema,
  failJobAttemptRequestSchema,
  heartbeatLeaseRequestSchema,
  idempotencyKeySchema,
  pauseWorkflowRunRequestSchema,
  processorHeartbeatRequestSchema,
  reportJobProgressRequestSchema,
  publishWorkflowRequestSchema,
  registerProcessorRequestSchema,
  startWorkflowRunRequestSchema,
  resumeWorkflowRunRequestSchema,
  updateProcessorCapabilitiesRequestSchema,
  updateScheduleRequestSchema,
  updateWorkflowDraftRequestSchema,
  uuidV7Schema,
  type AuthContext,
  type JobAttemptRecord,
  type JobLeaseRecord,
  type JobRecord,
  type Permission,
} from '@helix/contracts';

import {
  renderAdminDocumentStream,
  renderCustomerDocumentStream,
  type BrowserAssets,
} from '../entry-server.js';
import { UnmappedStripeCustomerError } from '../features/billing/billing-service.js';
import {
  StripeWebhookPayloadError,
  StripeWebhookSignatureError,
} from '../features/billing/stripe-adapter.js';
import type { BillingWebhookHandler } from '../features/billing/stripe-webhook.js';
import {
  AgentValidationError,
  type AgentAuthService,
  type AgentRecord,
} from '../features/agents/agent-auth.js';
import { RuntimeEventCursorExpiredError, type RuntimeEventStoreProjection, type RuntimeEventStoreRow } from '../features/runtime/event-store.js';
import {
  createRuntimeEventSseStream,
  type RuntimeEventStreamConfiguration,
} from '../features/runtime/live-event-stream.js';
import {
  createDefaultBrowserAuthProvider,
  hasValidCsrfToken,
  type BrowserAuthContext,
  type BrowserAuthProvider,
} from '../features/auth/browser-auth.js';
import { LocalAuthHttpController } from '../features/auth/local-auth-http.js';
import {
  LocalAuthValidationError,
  LocalUserAlreadyExistsError,
  type LocalAuthService,
} from '../features/auth/local-auth-service.js';
import { PasswordValidationError } from '../features/auth/password-hasher.js';
import {
  buildAdminControlPaneOverview,
  buildCustomerControlPaneOverview,
} from '../features/control-pane/overview.js';
import { listControlPaneSections } from '../features/control-pane/registry.js';
import { AuthorizationError, assertProjectPermission } from '../features/iam/authorization.js';
import {
  ProjectApiKeyValidationError,
  type ProjectApiKeyService,
  type ProjectApiKeyRecord,
} from '../features/iam/project-api-keys.js';
import {
  CustomRoleNotFoundError,
  CustomRolePrivilegeEscalationError,
  CustomRoleService,
  CustomRoleValidationError,
  DuplicateCustomRoleSlugError,
  InMemoryCustomRoleRepository,
  type CustomRoleRecord,
} from '../features/iam/custom-roles.js';
import type { SecurityAuditSink } from '../features/iam/security-audit.js';
import {
  AgentClaimRequiredError,
  StaleJobAttemptError,
  type JobService,
} from '../features/jobs/job-service.js';
import {
  WorkflowGraphValidationError,
  WorkflowRunIdempotencyConflictError,
  WorkflowVersionNotFoundError,
  type WorkflowService,
} from '../features/workflows/workflow-service.js';
import type { ScheduleService } from '../features/schedules/schedule-service.js';
import {
  ProcessorAgentRequiredError,
  ProcessorRegistrationNotFoundError,
  type ProcessorRegistryService,
} from '../features/processors/processor-registry.js';

type AppEnvironment = {
  Variables: {
    apiAuth: AuthContext;
    browserAuth: BrowserAuthContext;
  };
};

export interface ApiAuthRequest {
  readonly headers: Headers;
  readonly method: string;
  readonly url: URL;
}

export interface ApiAuthProvider {
  authenticate(request: ApiAuthRequest): Promise<AuthContext | null>;
}

export interface ProjectApiKeyAuthenticator {
  authenticateProjectApiKey(token: string): Promise<AuthContext | null>;
}

export interface AgentTokenAuthenticator {
  authenticateAgentToken(token: string): Promise<AuthContext | null>;
}

export function createApiAuthProvider(input: {
  readonly projectApiKeyAuthenticator?: ProjectApiKeyAuthenticator;
  readonly agentTokenAuthenticator?: AgentTokenAuthenticator;
}): ApiAuthProvider {
  return {
    async authenticate(request) {
      const token = getBearerToken(request.headers);

      if (token === null) {
        return null;
      }

      const projectAuth =
        (await input.projectApiKeyAuthenticator?.authenticateProjectApiKey(token)) ?? null;

      if (projectAuth !== null) {
        return projectAuth;
      }

      return (await input.agentTokenAuthenticator?.authenticateAgentToken(token)) ?? null;
    },
  };
}

export function createProjectApiKeyApiAuthProvider(
  authenticator: ProjectApiKeyAuthenticator,
): ApiAuthProvider {
  return createApiAuthProvider({ projectApiKeyAuthenticator: authenticator });
}

export interface CreateAppOptions {
  readonly apiAuthProvider?: ApiAuthProvider;
  readonly browserAuthProvider?: BrowserAuthProvider;
  readonly allowedBrowserOrigins?: readonly string[];
  readonly stripeBillingWebhookHandler?: BillingWebhookHandler;
  readonly customRoleService?: CustomRoleService;
  readonly jobService?: JobService;
  readonly workflowService?: WorkflowService;
  readonly scheduleService?: ScheduleService;
  readonly processorRegistryService?: ProcessorRegistryService;
  readonly runtimeEventStore?: RuntimeEventStoreProjection;
  readonly runtimeEventStream?: RuntimeEventStreamConfiguration;
  readonly browserAssets?: BrowserAssets;
  readonly localAuthService?: LocalAuthService;
  readonly secureBrowserCookies?: boolean;
  readonly readinessCheck?: () => Promise<void>;
  readonly projectApiKeyService?: ProjectApiKeyService;
  readonly agentAuthService?: AgentAuthService;
  readonly securityAuditSink?: SecurityAuditSink;
}

const unsafeMethods = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const adminReadPermission = 'admin:read';
const projectReadPermission = 'project:read';
const maximumRequestBodyBytes = 1024 * 1024;

export function createApp(options: CreateAppOptions = {}): Hono<AppEnvironment> {
  const app = new Hono<AppEnvironment>();
  const browserAuthProvider =
    options.browserAuthProvider ?? createDefaultBrowserAuthProvider(process.env);
  const browserSecurity = createBrowserSecurityMiddleware({
    allowedOrigins: options.allowedBrowserOrigins ?? [],
    browserAuthProvider,
  });
  const localAuthHttpController = options.localAuthService === undefined
    ? undefined
    : new LocalAuthHttpController({
        allowedOrigins: options.allowedBrowserOrigins ?? [],
        authService: options.localAuthService,
        secureCookies: options.secureBrowserCookies ?? false,
      });
  const securityAuditSink = options.securityAuditSink ?? new NoopSecurityAuditSink();
  const customRoleService =
    options.customRoleService ??
    new CustomRoleService({
      auditSink: securityAuditSink,
      repository: new InMemoryCustomRoleRepository(),
    });
  const jobService = options.jobService;
  const workflowService = options.workflowService;
  const scheduleService = options.scheduleService;
  const processorRegistryService = options.processorRegistryService;
  const runtimeEventStore = options.runtimeEventStore;
  const runtimeEventStream = options.runtimeEventStream ?? {};

  app.use(
    '*',
    bodyLimit({
      maxSize: maximumRequestBodyBytes,
      onError: (context) => context.json({ error: 'payload_too_large' }, 413),
    }),
  );

  app.get('/health', (context) =>
    context.json({
      service: '@helix/control-plane',
      status: 'ok',
    }),
  );

  app.get('/ready', async (context) => {
    try {
      await options.readinessCheck?.();
      return context.json({
        service: '@helix/control-plane',
        status: 'ready',
      });
    } catch {
      return context.json(
        {
          service: '@helix/control-plane',
          status: 'unavailable',
        },
        503,
        { 'cache-control': 'no-store' },
      );
    }
  });

  app.get('/login', (context) => {
    if (localAuthHttpController === undefined) {
      return context.json({ error: 'local_auth_not_configured' }, 503);
    }

    return localAuthHttpController.renderLogin(context.req.raw);
  });

  app.post('/auth/login', (context) => {
    if (localAuthHttpController === undefined) {
      return context.json({ error: 'local_auth_not_configured' }, 503);
    }

    return localAuthHttpController.login(context.req.raw);
  });

  app.post('/auth/logout', browserSecurity, (context) => {
    if (localAuthHttpController === undefined) {
      return context.json({ error: 'local_auth_not_configured' }, 503);
    }

    return localAuthHttpController.logout(context.req.raw);
  });

  app.post('/webhooks/stripe', async (context) => {
    if (options.stripeBillingWebhookHandler === undefined) {
      return context.json({ error: 'stripe_webhook_not_configured' }, 503);
    }

    try {
      const result = await options.stripeBillingWebhookHandler.handle({
        rawBody: await context.req.text(),
        signatureHeader: context.req.header('stripe-signature') ?? null,
      });

      return context.json({ received: true, duplicate: result.duplicate });
    } catch (error) {
      if (
        error instanceof StripeWebhookSignatureError ||
        error instanceof StripeWebhookPayloadError
      ) {
        return context.json({ error: 'invalid_stripe_webhook' }, 400);
      }

      if (error instanceof UnmappedStripeCustomerError) {
        return context.json({ error: 'unmapped_stripe_customer' }, 422);
      }

      throw error;
    }
  });

  app.post('/api/v1/agents/token', async (context) => {
    if (options.agentAuthService === undefined) {
      return context.json({ error: 'agent_auth_service_not_configured' }, 503);
    }

    const body = await readJsonObject(context);

    if (!body.ok) {
      return context.json({ error: body.error }, 400);
    }

    const request = exchangeAgentRegistrationCredentialRequestSchema.safeParse(body.value);

    if (!request.success) {
      return context.json({ error: 'invalid_agent_registration_credential' }, 400);
    }

    const issued = await options.agentAuthService.exchangeRegistrationCredential(
      request.data.registrationCredential,
    );

    if (issued === null) {
      return context.json({ error: 'invalid_agent_registration_credential' }, 401);
    }

    return context.json(
      {
        tokenId: issued.tokenId,
        token: issued.token,
        expiresAt: issued.expiresAt.toISOString(),
      },
      200,
      { 'cache-control': 'no-store' },
    );
  });

  app.use('/api/v1/*', createApiAuthMiddleware(options.apiAuthProvider));

  app.post('/api/v1/schedules', async (context) => {
    if (scheduleService === undefined) {
      return context.json({ error: 'schedule_service_not_configured' }, 503);
    }

    const body = await readJsonObject(context);

    if (!body.ok) {
      return context.json({ error: body.error }, 400);
    }

    const request = createScheduleRequestSchema.safeParse(body.value);

    if (!request.success) {
      return context.json({ error: 'invalid_schedule_request' }, 400);
    }

    try {
      const authContext = context.get('apiAuth');
      const schedule = await scheduleService.createSchedule(authContext, {
        tenantId: authContext.tenantId,
        projectId: authContext.projectId,
        request: request.data,
      });
      return context.json({ schedule }, 201);
    } catch (error) {
      return handleScheduleApiError(context, error);
    }
  });

  app.get('/api/v1/schedules', async (context) => {
    if (scheduleService === undefined) {
      return context.json({ error: 'schedule_service_not_configured' }, 503);
    }

    try {
      const authContext = context.get('apiAuth');
      const schedules = await scheduleService.listSchedules(authContext, {
        tenantId: authContext.tenantId,
        projectId: authContext.projectId,
      });
      return context.json({ schedules });
    } catch (error) {
      return handleScheduleApiError(context, error);
    }
  });

  app.get('/api/v1/schedules/:scheduleId', async (context) => {
    if (scheduleService === undefined) {
      return context.json({ error: 'schedule_service_not_configured' }, 503);
    }

    const scheduleId = uuidV7Schema.safeParse(context.req.param('scheduleId'));

    if (!scheduleId.success) {
      return context.json({ error: 'invalid_schedule_id' }, 400);
    }

    try {
      const authContext = context.get('apiAuth');
      const schedule = await scheduleService.getSchedule(authContext, {
        tenantId: authContext.tenantId,
        projectId: authContext.projectId,
        scheduleId: scheduleId.data,
      });

      if (schedule === null) {
        return context.json({ error: 'schedule_not_found' }, 404);
      }

      return context.json({ schedule });
    } catch (error) {
      return handleScheduleApiError(context, error);
    }
  });

  app.patch('/api/v1/schedules/:scheduleId', async (context) => {
    if (scheduleService === undefined) {
      return context.json({ error: 'schedule_service_not_configured' }, 503);
    }

    const scheduleId = uuidV7Schema.safeParse(context.req.param('scheduleId'));

    if (!scheduleId.success) {
      return context.json({ error: 'invalid_schedule_id' }, 400);
    }

    const body = await readJsonObject(context);

    if (!body.ok) {
      return context.json({ error: body.error }, 400);
    }

    const request = updateScheduleRequestSchema.safeParse(body.value);

    if (!request.success) {
      return context.json({ error: 'invalid_schedule_request' }, 400);
    }

    try {
      const authContext = context.get('apiAuth');
      const schedule = await scheduleService.updateSchedule(authContext, {
        tenantId: authContext.tenantId,
        projectId: authContext.projectId,
        scheduleId: scheduleId.data,
        request: request.data,
      });

      if (schedule === null) {
        return context.json({ error: 'schedule_not_found' }, 404);
      }

      return context.json({ schedule });
    } catch (error) {
      return handleScheduleApiError(context, error);
    }
  });

  app.delete('/api/v1/schedules/:scheduleId', async (context) => {
    if (scheduleService === undefined) {
      return context.json({ error: 'schedule_service_not_configured' }, 503);
    }

    const scheduleId = uuidV7Schema.safeParse(context.req.param('scheduleId'));

    if (!scheduleId.success) {
      return context.json({ error: 'invalid_schedule_id' }, 400);
    }

    try {
      const authContext = context.get('apiAuth');
      const deleted = await scheduleService.deleteSchedule(authContext, {
        tenantId: authContext.tenantId,
        projectId: authContext.projectId,
        scheduleId: scheduleId.data,
      });

      if (!deleted) {
        return context.json({ error: 'schedule_not_found' }, 404);
      }

      return context.body(null, 204);
    } catch (error) {
      return handleScheduleApiError(context, error);
    }
  });

  app.post('/api/v1/workflows', async (context) => {
    if (workflowService === undefined) {
      return context.json({ error: 'workflow_service_not_configured' }, 503);
    }

    const body = await readJsonObject(context);

    if (!body.ok) {
      return context.json({ error: body.error }, 400);
    }

    const request = createWorkflowRequestSchema.safeParse(body.value);

    if (!request.success) {
      return context.json({ error: 'invalid_workflow_request' }, 400);
    }

    try {
      const authContext = context.get('apiAuth');
      const workflow = await workflowService.createWorkflow(authContext, {
        tenantId: authContext.tenantId,
        projectId: authContext.projectId,
        request: request.data,
      });
      return context.json({ workflow }, 201);
    } catch (error) {
      return handleWorkflowApiError(context, error);
    }
  });

  app.get('/api/v1/workflows', async (context) => {
    if (workflowService === undefined) {
      return context.json({ error: 'workflow_service_not_configured' }, 503);
    }

    try {
      const authContext = context.get('apiAuth');
      const workflows = await workflowService.listWorkflows(authContext, {
        tenantId: authContext.tenantId,
        projectId: authContext.projectId,
      });
      return context.json({ workflows });
    } catch (error) {
      return handleWorkflowApiError(context, error);
    }
  });

  app.get('/api/v1/workflows/:workflowId', async (context) => {
    if (workflowService === undefined) {
      return context.json({ error: 'workflow_service_not_configured' }, 503);
    }

    const workflowId = uuidV7Schema.safeParse(context.req.param('workflowId'));

    if (!workflowId.success) {
      return context.json({ error: 'invalid_workflow_id' }, 400);
    }

    try {
      const authContext = context.get('apiAuth');
      const workflow = await workflowService.getWorkflow(authContext, {
        tenantId: authContext.tenantId,
        projectId: authContext.projectId,
        workflowId: workflowId.data,
      });

      if (workflow === null) {
        return context.json({ error: 'workflow_not_found' }, 404);
      }

      return context.json({ workflow });
    } catch (error) {
      return handleWorkflowApiError(context, error);
    }
  });

  app.get('/api/v1/workflows/:workflowId/stream', async (context) => {
    if (workflowService === undefined) {
      return context.json({ error: 'workflow_service_not_configured' }, 503);
    }

    if (runtimeEventStore === undefined) {
      return context.json({ error: 'runtime_event_store_not_configured' }, 503);
    }

    const workflowId = uuidV7Schema.safeParse(context.req.param('workflowId'));

    if (!workflowId.success) {
      return context.json({ error: 'invalid_workflow_id' }, 400);
    }

    const limit = parsePositiveIntegerQuery(context.req.query('limit') ?? null, 100, 500);

    if (limit === null) {
      return context.json({ error: 'invalid_limit' }, 400);
    }

    try {
      const authContext = context.get('apiAuth');
      const workflow = await workflowService.getWorkflow(authContext, {
        tenantId: authContext.tenantId,
        projectId: authContext.projectId,
        workflowId: workflowId.data,
      });

      if (workflow === null) {
        return context.json({ error: 'workflow_not_found' }, 404);
      }

      const streamInput = {
        tenantId: authContext.tenantId,
        projectId: authContext.projectId,
        workflowId: workflowId.data,
        after: context.req.query('cursor') ?? null,
        limit,
      };
      const initial = await runtimeEventStore.list(streamInput);

      return new Response(createRuntimeEventSseStream({
        ...runtimeEventStream,
        store: runtimeEventStore,
        input: streamInput,
        initial,
        reauthorize: createStreamAuthorizationCheck(
          options.apiAuthProvider,
          context.req.raw,
          authContext,
          'workflows:read',
        ),
        signal: context.req.raw.signal,
      }), {
        headers: {
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'content-type': 'text/event-stream; charset=utf-8',
          'x-accel-buffering': 'no',
        },
      });
    } catch (error) {
      if (error instanceof Error && error.message === 'Invalid runtime event cursor.') {
        return context.json({ error: 'invalid_cursor' }, 400);
      }

      if (error instanceof RuntimeEventCursorExpiredError) {
        return context.json({ error: 'retention_expired' }, 410);
      }

      return handleWorkflowApiError(context, error);
    }
  });

  app.patch('/api/v1/workflows/:workflowId', async (context) => {
    if (workflowService === undefined) {
      return context.json({ error: 'workflow_service_not_configured' }, 503);
    }

    const workflowId = uuidV7Schema.safeParse(context.req.param('workflowId'));

    if (!workflowId.success) {
      return context.json({ error: 'invalid_workflow_id' }, 400);
    }

    const body = await readJsonObject(context);

    if (!body.ok) {
      return context.json({ error: body.error }, 400);
    }

    const request = updateWorkflowDraftRequestSchema.safeParse(body.value);

    if (!request.success) {
      return context.json({ error: 'invalid_workflow_update_request' }, 400);
    }

    try {
      const authContext = context.get('apiAuth');
      const workflow = await workflowService.updateDraft(authContext, {
        tenantId: authContext.tenantId,
        projectId: authContext.projectId,
        workflowId: workflowId.data,
        request: request.data,
      });

      if (workflow === null) {
        return context.json({ error: 'workflow_not_found' }, 404);
      }

      return context.json({ workflow });
    } catch (error) {
      return handleWorkflowApiError(context, error);
    }
  });

  app.post('/api/v1/workflows/:workflowId/publish', async (context) => {
    if (workflowService === undefined) {
      return context.json({ error: 'workflow_service_not_configured' }, 503);
    }

    const workflowId = uuidV7Schema.safeParse(context.req.param('workflowId'));

    if (!workflowId.success) {
      return context.json({ error: 'invalid_workflow_id' }, 400);
    }

    const body = await readJsonObject(context);

    if (!body.ok) {
      return context.json({ error: body.error }, 400);
    }

    const request = publishWorkflowRequestSchema.safeParse(body.value);

    if (!request.success) {
      return context.json({ error: 'invalid_publish_request' }, 400);
    }

    try {
      const authContext = context.get('apiAuth');
      const version = await workflowService.publishWorkflow(authContext, {
        tenantId: authContext.tenantId,
        projectId: authContext.projectId,
        workflowId: workflowId.data,
      });

      if (version === null) {
        return context.json({ error: 'workflow_not_found' }, 404);
      }

      return context.json({ version }, 201);
    } catch (error) {
      return handleWorkflowApiError(context, error);
    }
  });

  app.get('/api/v1/workflows/:workflowId/runs', async (context) => {
    if (workflowService === undefined) {
      return context.json({ error: 'workflow_service_not_configured' }, 503);
    }

    const workflowId = uuidV7Schema.safeParse(context.req.param('workflowId'));

    if (!workflowId.success) {
      return context.json({ error: 'invalid_workflow_id' }, 400);
    }

    try {
      const authContext = context.get('apiAuth');
      const runs = await workflowService.listRuns(authContext, {
        tenantId: authContext.tenantId,
        projectId: authContext.projectId,
        workflowId: workflowId.data,
      });

      return context.json({ runs });
    } catch (error) {
      return handleWorkflowApiError(context, error);
    }
  });

  app.get('/api/v1/workflows/:workflowId/runs/:runId', async (context) => {
    if (workflowService === undefined) {
      return context.json({ error: 'workflow_service_not_configured' }, 503);
    }

    const workflowId = uuidV7Schema.safeParse(context.req.param('workflowId'));
    const runId = uuidV7Schema.safeParse(context.req.param('runId'));

    if (!workflowId.success) {
      return context.json({ error: 'invalid_workflow_id' }, 400);
    }

    if (!runId.success) {
      return context.json({ error: 'invalid_workflow_run_id' }, 400);
    }

    try {
      const authContext = context.get('apiAuth');
      const run = await workflowService.getRun(authContext, {
        tenantId: authContext.tenantId,
        projectId: authContext.projectId,
        workflowId: workflowId.data,
        runId: runId.data,
      });

      if (run === null) {
        return context.json({ error: 'workflow_run_not_found' }, 404);
      }

      return context.json({ run });
    } catch (error) {
      return handleWorkflowApiError(context, error);
    }
  });

  app.post('/api/v1/workflows/:workflowId/runs', async (context) => {
    if (workflowService === undefined) {
      return context.json({ error: 'workflow_service_not_configured' }, 503);
    }

    const workflowId = uuidV7Schema.safeParse(context.req.param('workflowId'));

    if (!workflowId.success) {
      return context.json({ error: 'invalid_workflow_id' }, 400);
    }

    const body = await readJsonObject(context);

    if (!body.ok) {
      return context.json({ error: body.error }, 400);
    }

    const request = startWorkflowRunRequestSchema.safeParse(body.value);

    if (!request.success) {
      return context.json({ error: 'invalid_workflow_run_request' }, 400);
    }

    const idempotencyKey = idempotencyKeySchema.safeParse(
      context.req.header('idempotency-key'),
    );

    if (!idempotencyKey.success) {
      return context.json({ error: 'invalid_idempotency_key' }, 400);
    }

    try {
      const authContext = context.get('apiAuth');
      const result = await workflowService.startRun(authContext, {
        tenantId: authContext.tenantId,
        projectId: authContext.projectId,
        workflowId: workflowId.data,
        idempotencyKey: idempotencyKey.data,
        request: request.data,
      });

      if (result === null) {
        return context.json({ error: 'workflow_not_found' }, 404);
      }

      return context.json({ run: result.run }, result.created ? 201 : 200);
    } catch (error) {
      return handleWorkflowApiError(context, error);
    }
  });

  app.post('/api/v1/workflows/:workflowId/runs/:runId/pause', async (context) => {
    if (workflowService === undefined) {
      return context.json({ error: 'workflow_service_not_configured' }, 503);
    }

    const workflowId = uuidV7Schema.safeParse(context.req.param('workflowId'));
    const runId = uuidV7Schema.safeParse(context.req.param('runId'));

    if (!workflowId.success) {
      return context.json({ error: 'invalid_workflow_id' }, 400);
    }

    if (!runId.success) {
      return context.json({ error: 'invalid_workflow_run_id' }, 400);
    }

    const body = await readJsonObject(context);

    if (!body.ok) {
      return context.json({ error: body.error }, 400);
    }

    const request = pauseWorkflowRunRequestSchema.safeParse(body.value);

    if (!request.success) {
      return context.json({ error: 'invalid_workflow_pause_request' }, 400);
    }

    try {
      const authContext = context.get('apiAuth');
      const run = await workflowService.pauseRun(authContext, {
        tenantId: authContext.tenantId,
        projectId: authContext.projectId,
        workflowId: workflowId.data,
        runId: runId.data,
      });

      if (run === null) {
        return context.json({ error: 'workflow_run_not_found' }, 404);
      }

      return context.json({ run });
    } catch (error) {
      return handleWorkflowApiError(context, error);
    }
  });

  app.post('/api/v1/workflows/:workflowId/runs/:runId/resume', async (context) => {
    if (workflowService === undefined) {
      return context.json({ error: 'workflow_service_not_configured' }, 503);
    }

    const workflowId = uuidV7Schema.safeParse(context.req.param('workflowId'));
    const runId = uuidV7Schema.safeParse(context.req.param('runId'));

    if (!workflowId.success) {
      return context.json({ error: 'invalid_workflow_id' }, 400);
    }

    if (!runId.success) {
      return context.json({ error: 'invalid_workflow_run_id' }, 400);
    }

    const body = await readJsonObject(context);

    if (!body.ok) {
      return context.json({ error: body.error }, 400);
    }

    const request = resumeWorkflowRunRequestSchema.safeParse(body.value);

    if (!request.success) {
      return context.json({ error: 'invalid_workflow_resume_request' }, 400);
    }

    try {
      const authContext = context.get('apiAuth');
      const run = await workflowService.resumeRun(authContext, {
        tenantId: authContext.tenantId,
        projectId: authContext.projectId,
        workflowId: workflowId.data,
        runId: runId.data,
      });

      if (run === null) {
        return context.json({ error: 'workflow_run_not_found' }, 404);
      }

      return context.json({ run });
    } catch (error) {
      return handleWorkflowApiError(context, error);
    }
  });

  app.post('/api/v1/signals/:workflowId', async (context) => {
    if (workflowService === undefined) {
      return context.json({ error: 'workflow_service_not_configured' }, 503);
    }

    const workflowId = uuidV7Schema.safeParse(context.req.param('workflowId'));

    if (!workflowId.success) {
      return context.json({ error: 'invalid_workflow_id' }, 400);
    }

    const body = await readJsonObject(context);

    if (!body.ok) {
      return context.json({ error: body.error }, 400);
    }

    const request = deliverWorkflowSignalRequestSchema.safeParse(body.value);

    if (!request.success) {
      return context.json({ error: 'invalid_workflow_signal_request' }, 400);
    }

    try {
      const authContext = context.get('apiAuth');
      const result = await workflowService.deliverSignal(authContext, {
        tenantId: authContext.tenantId,
        projectId: authContext.projectId,
        workflowId: workflowId.data,
        request: request.data,
      });

      if (result === null) {
        return context.json({ error: 'workflow_signal_not_found' }, 404);
      }

      return context.json({ step: result.step, duplicate: result.duplicate }, result.duplicate ? 200 : 202);
    } catch (error) {
      return handleWorkflowApiError(context, error);
    }
  });

  app.post('/api/v1/workflows/:workflowId/runs/:runId/approvals/:stepId', async (context) => {
    if (workflowService === undefined) {
      return context.json({ error: 'workflow_service_not_configured' }, 503);
    }

    const workflowId = uuidV7Schema.safeParse(context.req.param('workflowId'));
    const runId = uuidV7Schema.safeParse(context.req.param('runId'));
    const stepId = context.req.param('stepId');

    if (!workflowId.success) {
      return context.json({ error: 'invalid_workflow_id' }, 400);
    }

    if (!runId.success) {
      return context.json({ error: 'invalid_workflow_run_id' }, 400);
    }

    if (stepId.trim().length === 0) {
      return context.json({ error: 'invalid_workflow_step_id' }, 400);
    }

    const body = await readJsonObject(context);

    if (!body.ok) {
      return context.json({ error: body.error }, 400);
    }

    const request = completeWorkflowApprovalRequestSchema.safeParse(body.value);

    if (!request.success) {
      return context.json({ error: 'invalid_workflow_approval_request' }, 400);
    }

    try {
      const authContext = context.get('apiAuth');
      const result = await workflowService.completeApproval(authContext, {
        tenantId: authContext.tenantId,
        projectId: authContext.projectId,
        workflowId: workflowId.data,
        runId: runId.data,
        stepId,
        request: request.data,
      });

      if (result === null) {
        return context.json({ error: 'workflow_approval_not_found' }, 404);
      }

      return context.json({ step: result.step, duplicate: result.duplicate }, result.duplicate ? 200 : 202);
    } catch (error) {
      return handleWorkflowApiError(context, error);
    }
  });

  app.post('/api/v1/processors/register', async (context) => {
    if (processorRegistryService === undefined) {
      return context.json({ error: 'processor_registry_service_not_configured' }, 503);
    }

    const body = await readJsonObject(context);

    if (!body.ok) {
      return context.json({ error: body.error }, 400);
    }

    const request = registerProcessorRequestSchema.safeParse(body.value);

    if (!request.success) {
      return context.json({ error: 'invalid_processor_registration_request' }, 400);
    }

    try {
      const authContext = context.get('apiAuth');
      const processor = await processorRegistryService.registerProcessor(authContext, {
        tenantId: authContext.tenantId,
        projectId: authContext.projectId,
        agentId: authContext.principal.id,
        ...request.data,
      });
      return context.json({ processor }, 201);
    } catch (error) {
      return handleProcessorApiError(context, error);
    }
  });

  app.post('/api/v1/processors/:processorId/heartbeat', async (context) => {
    if (processorRegistryService === undefined) {
      return context.json({ error: 'processor_registry_service_not_configured' }, 503);
    }

    const processorId = uuidV7Schema.safeParse(context.req.param('processorId'));

    if (!processorId.success) {
      return context.json({ error: 'invalid_processor_id' }, 400);
    }

    const body = await readJsonObject(context);

    if (!body.ok) {
      return context.json({ error: body.error }, 400);
    }

    const request = processorHeartbeatRequestSchema.safeParse(body.value);

    if (!request.success) {
      return context.json({ error: 'invalid_processor_heartbeat_request' }, 400);
    }

    try {
      const authContext = context.get('apiAuth');
      const processor = await processorRegistryService.reportHeartbeat(authContext, {
        tenantId: authContext.tenantId,
        projectId: authContext.projectId,
        processorId: processorId.data,
        request: request.data,
      });

      if (processor === null) {
        return context.json({ error: 'processor_not_found' }, 404);
      }

      return context.json({ processor });
    } catch (error) {
      return handleProcessorApiError(context, error);
    }
  });

  app.patch('/api/v1/processors/:processorId/capabilities', async (context) => {
    if (processorRegistryService === undefined) {
      return context.json({ error: 'processor_registry_service_not_configured' }, 503);
    }

    const processorId = uuidV7Schema.safeParse(context.req.param('processorId'));

    if (!processorId.success) {
      return context.json({ error: 'invalid_processor_id' }, 400);
    }

    const body = await readJsonObject(context);

    if (!body.ok) {
      return context.json({ error: body.error }, 400);
    }

    const request = updateProcessorCapabilitiesRequestSchema.safeParse(body.value);

    if (!request.success) {
      return context.json({ error: 'invalid_processor_capabilities_request' }, 400);
    }

    try {
      const authContext = context.get('apiAuth');
      const processor = await processorRegistryService.updateCapabilities(authContext, {
        tenantId: authContext.tenantId,
        projectId: authContext.projectId,
        processorId: processorId.data,
        ...request.data,
      });
      return context.json({ processor });
    } catch (error) {
      return handleProcessorApiError(context, error);
    }
  });

  app.get('/api/v1/processors', async (context) => {
    if (processorRegistryService === undefined) {
      return context.json({ error: 'processor_registry_service_not_configured' }, 503);
    }

    try {
      const authContext = context.get('apiAuth');
      const processors = await processorRegistryService.listProcessors(authContext, {
        tenantId: authContext.tenantId,
        projectId: authContext.projectId,
      });
      return context.json({ processors });
    } catch (error) {
      return handleProcessorApiError(context, error);
    }
  });

  app.get('/api/v1/jobs/stream', async (context) => {
    if (runtimeEventStore === undefined) {
      return context.json({ error: 'runtime_event_store_not_configured' }, 503);
    }

    const limit = parsePositiveIntegerQuery(context.req.query('limit') ?? null, 100, 500);
    const workflowId = context.req.query('workflowId');
    const parsedWorkflowId = workflowId === undefined ? undefined : uuidV7Schema.safeParse(workflowId);
    const metadata = parseMetadataFilters(context.req.query());

    if (limit === null || (parsedWorkflowId !== undefined && !parsedWorkflowId.success) || metadata === null) {
      return context.json({ error: 'invalid_stream_filter' }, 400);
    }

    try {
      const authContext = context.get('apiAuth');
      assertProjectPermission(authContext, { tenantId: authContext.tenantId, projectId: authContext.projectId }, 'jobs:read');
      const streamInput = {
        tenantId: authContext.tenantId,
        projectId: authContext.projectId,
        eventDomain: 'job' as const,
        workflowId: parsedWorkflowId?.data,
        metadata: Object.keys(metadata).length === 0 ? undefined : metadata,
        after: context.req.query('cursor') ?? null,
        limit,
      };
      const initial = await runtimeEventStore.list(streamInput);

      return new Response(createRuntimeEventSseStream({
        ...runtimeEventStream,
        store: runtimeEventStore,
        input: streamInput,
        initial,
        reauthorize: createStreamAuthorizationCheck(
          options.apiAuthProvider,
          context.req.raw,
          authContext,
          'jobs:read',
        ),
        signal: context.req.raw.signal,
      }), {
        headers: {
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'content-type': 'text/event-stream; charset=utf-8',
          'x-accel-buffering': 'no',
        },
      });
    } catch (error) {
      if (error instanceof Error && error.message === 'Invalid runtime event cursor.') {
        return context.json({ error: 'invalid_cursor' }, 400);
      }

      if (error instanceof RuntimeEventCursorExpiredError) {
        return context.json({ error: 'retention_expired' }, 410);
      }

      return handleJobApiError(context, error);
    }
  });

  app.post('/api/v1/jobs', async (context) => {
    if (jobService === undefined) {
      return context.json({ error: 'job_service_not_configured' }, 503);
    }

    const body = await readJsonObject(context);

    if (!body.ok) {
      return context.json({ error: body.error }, 400);
    }

    const request = createJobRequestSchema.safeParse(body.value);

    if (!request.success) {
      return context.json({ error: 'invalid_job_request' }, 400);
    }

    const idempotencyKey = idempotencyKeySchema.safeParse(
      context.req.header('idempotency-key'),
    );

    if (!idempotencyKey.success) {
      return context.json({ error: 'invalid_idempotency_key' }, 400);
    }

    try {
      const authContext = context.get('apiAuth');
      const result = await jobService.createJob(authContext, {
        tenantId: authContext.tenantId,
        projectId: authContext.projectId,
        idempotencyKey: idempotencyKey.data,
        request: request.data,
      });
      const response = { job: result.job, ready: result.ready };

      if (result.created) {
        return context.json(response, 201);
      }

      return context.json(response);
    } catch (error) {
      return handleJobApiError(context, error);
    }
  });

  app.post('/api/v1/jobs/claim', async (context) => {
    if (jobService === undefined) {
      return context.json({ error: 'job_service_not_configured' }, 503);
    }

    const body = await readJsonObject(context);

    if (!body.ok) {
      return context.json({ error: body.error }, 400);
    }

    const request = claimJobRequestSchema.safeParse(body.value);

    if (!request.success) {
      return context.json({ error: 'invalid_claim_request' }, 400);
    }

    try {
      const authContext = context.get('apiAuth');
      const claim = await jobService.claimReadyJob(authContext, {
        tenantId: authContext.tenantId,
        projectId: authContext.projectId,
        request: request.data,
      });

      return context.json(claim);
    } catch (error) {
      return handleJobApiError(context, error);
    }
  });

  app.get('/api/v1/jobs', async (context) => {
    if (jobService === undefined) {
      return context.json({ error: 'job_service_not_configured' }, 503);
    }

    try {
      const authContext = context.get('apiAuth');
      const jobs = await jobService.listJobs(authContext, {
        tenantId: authContext.tenantId,
        projectId: authContext.projectId,
      });

      return context.json({ jobs });
    } catch (error) {
      return handleJobApiError(context, error);
    }
  });

  app.post('/api/v1/jobs/:jobId/leases/:leaseId/heartbeat', async (context) => {
    if (jobService === undefined) {
      return context.json({ error: 'job_service_not_configured' }, 503);
    }

    const jobId = uuidV7Schema.safeParse(context.req.param('jobId'));
    const leaseId = uuidV7Schema.safeParse(context.req.param('leaseId'));

    if (!jobId.success) {
      return context.json({ error: 'invalid_job_id' }, 400);
    }

    if (!leaseId.success) {
      return context.json({ error: 'invalid_lease_id' }, 400);
    }

    const body = await readJsonObject(context);

    if (!body.ok) {
      return context.json({ error: body.error }, 400);
    }

    const request = heartbeatLeaseRequestSchema.safeParse(body.value);

    if (!request.success) {
      return context.json({ error: 'invalid_heartbeat_request' }, 400);
    }

    try {
      const authContext = context.get('apiAuth');
      const lease = await jobService.heartbeatLease(authContext, {
        tenantId: authContext.tenantId,
        projectId: authContext.projectId,
        jobId: jobId.data,
        leaseId: leaseId.data,
        request: request.data,
      });

      if (lease === null) {
        return context.json({ error: 'lease_not_found' }, 404);
      }

      return context.json({ lease });
    } catch (error) {
      return handleJobApiError(context, error);
    }
  });

  app.post('/api/v1/jobs/:jobId/attempts/:attemptId/leases/:leaseId/progress', async (context) => {
    if (jobService === undefined) {
      return context.json({ error: 'job_service_not_configured' }, 503);
    }

    const jobId = uuidV7Schema.safeParse(context.req.param('jobId'));
    const attemptId = uuidV7Schema.safeParse(context.req.param('attemptId'));
    const leaseId = uuidV7Schema.safeParse(context.req.param('leaseId'));

    if (!jobId.success) {
      return context.json({ error: 'invalid_job_id' }, 400);
    }

    if (!attemptId.success) {
      return context.json({ error: 'invalid_attempt_id' }, 400);
    }

    if (!leaseId.success) {
      return context.json({ error: 'invalid_lease_id' }, 400);
    }

    const body = await readJsonObject(context);

    if (!body.ok) {
      return context.json({ error: body.error }, 400);
    }

    const request = reportJobProgressRequestSchema.safeParse(body.value);

    if (!request.success) {
      return context.json({ error: 'invalid_progress_request' }, 400);
    }

    try {
      const authContext = context.get('apiAuth');
      const accepted = await jobService.reportProgress(authContext, {
        tenantId: authContext.tenantId,
        projectId: authContext.projectId,
        jobId: jobId.data,
        attemptId: attemptId.data,
        leaseId: leaseId.data,
        request: request.data,
      });

      if (!accepted) {
        return context.json({ error: 'attempt_not_found' }, 404);
      }

      return context.json({ accepted: true }, 202);
    } catch (error) {
      return handleJobApiError(context, error);
    }
  });

  app.post('/api/v1/jobs/:jobId/attempts/:attemptId/leases/:leaseId/complete', async (context) => {
    if (jobService === undefined) {
      return context.json({ error: 'job_service_not_configured' }, 503);
    }

    const jobId = uuidV7Schema.safeParse(context.req.param('jobId'));
    const attemptId = uuidV7Schema.safeParse(context.req.param('attemptId'));
    const leaseId = uuidV7Schema.safeParse(context.req.param('leaseId'));

    if (!jobId.success) {
      return context.json({ error: 'invalid_job_id' }, 400);
    }

    if (!attemptId.success) {
      return context.json({ error: 'invalid_attempt_id' }, 400);
    }

    if (!leaseId.success) {
      return context.json({ error: 'invalid_lease_id' }, 400);
    }

    const body = await readJsonObject(context);

    if (!body.ok) {
      return context.json({ error: body.error }, 400);
    }

    const request = completeJobAttemptRequestSchema.safeParse(body.value);

    if (!request.success) {
      return context.json({ error: 'invalid_complete_request' }, 400);
    }

    try {
      const authContext = context.get('apiAuth');
      const result = await jobService.completeJobAttempt(authContext, {
        tenantId: authContext.tenantId,
        projectId: authContext.projectId,
        jobId: jobId.data,
        attemptId: attemptId.data,
        leaseId: leaseId.data,
      });

      if (result === null) {
        return context.json({ error: 'attempt_not_found' }, 404);
      }

      return context.json(result);
    } catch (error) {
      return handleJobApiError(context, error);
    }
  });

  app.post('/api/v1/jobs/:jobId/attempts/:attemptId/leases/:leaseId/fail', async (context) => {
    if (jobService === undefined) {
      return context.json({ error: 'job_service_not_configured' }, 503);
    }

    const jobId = uuidV7Schema.safeParse(context.req.param('jobId'));
    const attemptId = uuidV7Schema.safeParse(context.req.param('attemptId'));
    const leaseId = uuidV7Schema.safeParse(context.req.param('leaseId'));

    if (!jobId.success) {
      return context.json({ error: 'invalid_job_id' }, 400);
    }

    if (!attemptId.success) {
      return context.json({ error: 'invalid_attempt_id' }, 400);
    }

    if (!leaseId.success) {
      return context.json({ error: 'invalid_lease_id' }, 400);
    }

    const body = await readJsonObject(context);

    if (!body.ok) {
      return context.json({ error: body.error }, 400);
    }

    const request = failJobAttemptRequestSchema.safeParse(body.value);

    if (!request.success) {
      return context.json({ error: 'invalid_fail_request' }, 400);
    }

    try {
      const authContext = context.get('apiAuth');
      const result = await jobService.failJobAttempt(authContext, {
        tenantId: authContext.tenantId,
        projectId: authContext.projectId,
        jobId: jobId.data,
        attemptId: attemptId.data,
        leaseId: leaseId.data,
        request: request.data,
      });

      if (result === null) {
        return context.json({ error: 'attempt_not_found' }, 404);
      }

      return context.json(result);
    } catch (error) {
      return handleJobApiError(context, error);
    }
  });

  app.get('/api/v1/jobs/:jobId/history', async (context) => {
    if (jobService === undefined) {
      return context.json({ error: 'job_service_not_configured' }, 503);
    }

    const jobId = uuidV7Schema.safeParse(context.req.param('jobId'));

    if (!jobId.success) {
      return context.json({ error: 'invalid_job_id' }, 400);
    }

    try {
      const authContext = context.get('apiAuth');
      const history = await jobService.getJobHistory(authContext, {
        tenantId: authContext.tenantId,
        projectId: authContext.projectId,
        jobId: jobId.data,
      });

      if (history === null) {
        return context.json({ error: 'job_not_found' }, 404);
      }

      return context.json(history);
    } catch (error) {
      return handleJobApiError(context, error);
    }
  });

  app.get('/api/v1/jobs/:jobId', async (context) => {
    if (jobService === undefined) {
      return context.json({ error: 'job_service_not_configured' }, 503);
    }

    const jobId = uuidV7Schema.safeParse(context.req.param('jobId'));

    if (!jobId.success) {
      return context.json({ error: 'invalid_job_id' }, 400);
    }

    try {
      const authContext = context.get('apiAuth');
      const result = await jobService.getJob(authContext, {
        tenantId: authContext.tenantId,
        projectId: authContext.projectId,
        jobId: jobId.data,
      });

      if (result === null) {
        return context.json({ error: 'job_not_found' }, 404);
      }

      return context.json({ job: result.job, ready: result.ready });
    } catch (error) {
      return handleJobApiError(context, error);
    }
  });

  app.get(
    '/browser/api/v1/control-pane/overview',
    browserSecurity,
    requireBrowserPermission(projectReadPermission, 'missing_project_read_permission'),
    (context) => context.json(buildCustomerControlPaneOverview(context.get('browserAuth'))),
  );

  app.get(
    '/browser/api/v1/project-api-keys',
    browserSecurity,
    requireBrowserPermission(
      'project_api_keys:read',
      'missing_project_api_key_read_permission',
    ),
    async (context) => {
      if (options.projectApiKeyService === undefined) {
        return context.json({ error: 'project_api_key_service_not_configured' }, 503);
      }

      const browserAuth = context.get('browserAuth');
      const keys = await options.projectApiKeyService.listProjectApiKeys(
        toAuthContext(browserAuth),
        { tenantId: browserAuth.tenantId, projectId: browserAuth.projectId },
      );
      return context.json({ projectApiKeys: keys.map(toProjectApiKeyResponse) });
    },
  );

  app.post(
    '/browser/api/v1/project-api-keys',
    browserSecurity,
    requireBrowserPermission(
      'project_api_keys:create',
      'missing_project_api_key_create_permission',
    ),
    async (context) => {
      if (options.projectApiKeyService === undefined) {
        return context.json({ error: 'project_api_key_service_not_configured' }, 503);
      }

      const body = await readJsonObject(context);

      if (!body.ok) {
        return context.json({ error: body.error }, 400);
      }

      try {
        const browserAuth = context.get('browserAuth');
        const created = await options.projectApiKeyService.createProjectApiKey(
          toAuthContext(browserAuth),
          {
            tenantId: browserAuth.tenantId,
            projectId: browserAuth.projectId,
            name: getRequiredString(body.value, 'name'),
            permissions: getPermissionArray(body.value, 'permissions'),
          },
        );
        return context.json(created, 201, { 'cache-control': 'no-store' });
      } catch (error) {
        return handleMachineCredentialAdminError(context, error);
      }
    },
  );

  app.delete(
    '/browser/api/v1/project-api-keys/:keyId',
    browserSecurity,
    requireBrowserPermission(
      'project_api_keys:revoke',
      'missing_project_api_key_revoke_permission',
    ),
    async (context) => {
      if (options.projectApiKeyService === undefined) {
        return context.json({ error: 'project_api_key_service_not_configured' }, 503);
      }

      const keyId = uuidV7Schema.safeParse(context.req.param('keyId'));

      if (!keyId.success) {
        return context.json({ error: 'invalid_project_api_key_id' }, 400);
      }

      const browserAuth = context.get('browserAuth');
      try {
        await options.projectApiKeyService.revokeProjectApiKey(
          toAuthContext(browserAuth),
          {
            tenantId: browserAuth.tenantId,
            projectId: browserAuth.projectId,
            id: keyId.data,
          },
        );
        return context.body(null, 204);
      } catch (error) {
        return handleMachineCredentialAdminError(context, error);
      }
    },
  );

  app.get(
    '/browser/api/v1/agents',
    browserSecurity,
    requireBrowserPermission('agents:read', 'missing_agent_read_permission'),
    async (context) => {
      if (options.agentAuthService === undefined) {
        return context.json({ error: 'agent_auth_service_not_configured' }, 503);
      }

      const browserAuth = context.get('browserAuth');
      const agents = await options.agentAuthService.listAgents(
        toAuthContext(browserAuth),
        { tenantId: browserAuth.tenantId, projectId: browserAuth.projectId },
      );
      return context.json({ agents: agents.map(toAgentResponse) });
    },
  );

  app.post(
    '/browser/api/v1/agents',
    browserSecurity,
    requireBrowserPermission('agents:register', 'missing_agent_register_permission'),
    async (context) => {
      if (options.agentAuthService === undefined) {
        return context.json({ error: 'agent_auth_service_not_configured' }, 503);
      }

      const body = await readJsonObject(context);

      if (!body.ok) {
        return context.json({ error: body.error }, 400);
      }

      try {
        const browserAuth = context.get('browserAuth');
        const registered = await options.agentAuthService.registerAgent(
          toAuthContext(browserAuth),
          {
            tenantId: browserAuth.tenantId,
            projectId: browserAuth.projectId,
            name: getRequiredString(body.value, 'name'),
            permissions: getPermissionArray(body.value, 'permissions'),
          },
        );
        return context.json(registered, 201, { 'cache-control': 'no-store' });
      } catch (error) {
        return handleMachineCredentialAdminError(context, error);
      }
    },
  );

  app.delete(
    '/browser/api/v1/agents/:agentId',
    browserSecurity,
    requireBrowserPermission('agents:revoke', 'missing_agent_revoke_permission'),
    async (context) => {
      if (options.agentAuthService === undefined) {
        return context.json({ error: 'agent_auth_service_not_configured' }, 503);
      }

      const agentId = uuidV7Schema.safeParse(context.req.param('agentId'));

      if (!agentId.success) {
        return context.json({ error: 'invalid_agent_id' }, 400);
      }

      const browserAuth = context.get('browserAuth');
      try {
        await options.agentAuthService.revokeAgent(toAuthContext(browserAuth), {
          tenantId: browserAuth.tenantId,
          projectId: browserAuth.projectId,
          id: agentId.data,
        });
        return context.body(null, 204);
      } catch (error) {
        return handleMachineCredentialAdminError(context, error);
      }
    },
  );

  app.use('/admin', browserSecurity);
  app.use('/admin/*', browserSecurity);
  app.use('/admin', requireBrowserPermission(adminReadPermission, 'missing_admin_read_permission'));
  app.use('/admin/*', requireBrowserPermission(adminReadPermission, 'missing_admin_read_permission'));

  app.get('/admin/api/v1/session', (context) =>
    context.json(toSessionResponse(context.get('browserAuth'))),
  );

  app.get(
    '/admin/api/v1/users',
    requireBrowserPermission('iam:users:read', 'missing_user_read_permission'),
    async (context) => {
      if (options.localAuthService === undefined) {
        return context.json({ error: 'local_auth_not_configured' }, 503);
      }

      const browserAuth = context.get('browserAuth');
      const users = await options.localAuthService.listUsers(
        toAuthContext(browserAuth),
        { tenantId: browserAuth.tenantId, projectId: browserAuth.projectId },
      );
      return context.json({ users: users.map(toLocalUserResponse) });
    },
  );

  app.post(
    '/admin/api/v1/users',
    requireBrowserPermission('iam:users:write', 'missing_user_write_permission'),
    async (context) => {
      if (options.localAuthService === undefined) {
        return context.json({ error: 'local_auth_not_configured' }, 503);
      }

      const body = await readJsonObject(context);

      if (!body.ok) {
        return context.json({ error: body.error }, 400);
      }

      try {
        const browserAuth = context.get('browserAuth');
        const user = await options.localAuthService.createUser(
          {
            actorContext: toAuthContext(browserAuth),
            email: getRequiredString(body.value, 'email'),
            password: getRequiredString(body.value, 'password'),
            displayName: getRequiredString(body.value, 'displayName'),
            tenantId: browserAuth.tenantId,
            organizationId: browserAuth.organizationId,
            projectId: browserAuth.projectId,
            permissions: getPermissionArray(body.value, 'permissions'),
          },
          securityAuditSink,
        );
        return context.json({ user: toLocalUserResponse(user) }, 201);
      } catch (error) {
        return handleLocalAuthAdminError(context, error);
      }
    },
  );

  app.delete(
    '/admin/api/v1/users/:userId',
    requireBrowserPermission('iam:users:write', 'missing_user_write_permission'),
    async (context) => {
      if (options.localAuthService === undefined) {
        return context.json({ error: 'local_auth_not_configured' }, 503);
      }

      const browserAuth = context.get('browserAuth');
      const userId = context.req.param('userId');

      if (userId === browserAuth.memberId) {
        return context.json({ error: 'cannot_disable_current_user' }, 400);
      }

      const disabled = await options.localAuthService.disableUser(
        userId,
        { tenantId: browserAuth.tenantId, projectId: browserAuth.projectId },
        {
          actorContext: toAuthContext(browserAuth),
          auditSink: securityAuditSink,
        },
      );

      if (!disabled) {
        return context.json({ error: 'local_user_not_found' }, 404);
      }

      return context.body(null, 204);
    },
  );

  app.get('/admin/api/v1/control-pane/overview', (context) =>
    context.json(buildAdminControlPaneOverview(context.get('browserAuth'))),
  );

  app.get('/admin/api/v1/ops-dashboard', async (context) => {
    if (runtimeEventStore === undefined) {
      return context.json({ error: 'runtime_event_store_not_configured' }, 503);
    }

    const browserAuth = context.get('browserAuth');
    const events = await runtimeEventStore.list({
      tenantId: browserAuth.tenantId,
      projectId: browserAuth.projectId,
      limit: 50,
    });
    const timeline = events.events
      .map(toAdminOpsTimelineItem)
      .sort((left, right) => right.sequence - left.sequence);

    return context.json({
      audience: 'admin',
      tenantId: browserAuth.tenantId,
      projectId: browserAuth.projectId,
      mode: 'read_only',
      health: {
        totalEvents: events.events.length,
        failingEvents: timeline.filter((item) => item.status === 'failed').length,
      },
      timeline,
      nextCursor: events.nextCursor,
      rawDataPolicy: 'Raw payloads and logs are hidden by default.',
    });
  });

  app.get('/admin/api/v1/job-views', async (context) => {
    if (jobService === undefined) {
      return context.json({ error: 'job_service_not_configured' }, 503);
    }

    try {
      const browserAuth = context.get('browserAuth');
      const scope = {
        tenantId: browserAuth.tenantId,
        projectId: browserAuth.projectId,
      };
      const authContext = toAuthContext(browserAuth);
      const jobs = await jobService.listJobs(authContext, scope);
      const histories = await Promise.all(
        jobs.map((job) =>
          jobService.getJobHistory(authContext, { ...scope, jobId: job.id }),
        ),
      );
      const details = histories
        .filter((history): history is NonNullable<typeof history> => history !== null)
        .map(toAdminJobDetail);
      const summaries = jobs.map((job) => toAdminJobSummary(job, details));

      return context.json({
        audience: 'admin',
        tenantId: browserAuth.tenantId,
        projectId: browserAuth.projectId,
        mode: 'read_only',
        jobs: summaries,
        dlq: summaries.filter((job) => job.state === 'dead_lettered'),
        details,
        mutations: [],
        rawDataPolicy: 'Raw payloads and logs are hidden by default.',
      });
    } catch (error) {
      return handleJobApiError(context, error);
    }
  });

  app.get('/admin/api/v1/iam/custom-roles', async (context) => {
    try {
      const customRoles = await customRoleService.listCustomRoles(
        toAuthContext(context.get('browserAuth')),
        { tenantId: context.get('browserAuth').tenantId },
      );

      return context.json({
        customRoles: customRoles.map(toCustomRoleResponse),
      });
    } catch (error) {
      return handleCustomRoleError(context, error);
    }
  });

  app.post('/admin/api/v1/iam/custom-roles', async (context) => {
    const body = await readJsonObject(context);

    if (!body.ok) {
      return context.json({ error: body.error }, 400);
    }

    try {
      const customRole = await customRoleService.createCustomRole(
        toAuthContext(context.get('browserAuth')),
        {
          tenantId: context.get('browserAuth').tenantId,
          slug: getStringField(body.value, 'slug'),
          name: getStringField(body.value, 'name'),
          permissions: getStringArrayField(body.value, 'permissions'),
        },
      );

      return context.json({ customRole: toCustomRoleResponse(customRole) }, 201);
    } catch (error) {
      return handleCustomRoleError(context, error);
    }
  });

  app.patch('/admin/api/v1/iam/custom-roles/:roleId', async (context) => {
    const body = await readJsonObject(context);

    if (!body.ok) {
      return context.json({ error: body.error }, 400);
    }

    try {
      const customRole = await customRoleService.updateCustomRole(
        toAuthContext(context.get('browserAuth')),
        {
          tenantId: context.get('browserAuth').tenantId,
          id: context.req.param('roleId'),
          name: getStringField(body.value, 'name'),
          permissions: getStringArrayField(body.value, 'permissions'),
        },
      );

      return context.json({ customRole: toCustomRoleResponse(customRole) });
    } catch (error) {
      return handleCustomRoleError(context, error);
    }
  });

  app.delete('/admin/api/v1/iam/custom-roles/:roleId', async (context) => {
    try {
      const customRole = await customRoleService.disableCustomRole(
        toAuthContext(context.get('browserAuth')),
        {
          tenantId: context.get('browserAuth').tenantId,
          id: context.req.param('roleId'),
        },
      );

      return context.json({ customRole: toCustomRoleResponse(customRole) });
    } catch (error) {
      return handleCustomRoleError(context, error);
    }
  });

  for (const customerSsrPath of listControlPaneSections('customer').map(
    (section) => section.path,
  )) {
    app.get(
      customerSsrPath,
      browserSecurity,
      requireBrowserPermission(projectReadPermission, 'missing_project_read_permission'),
      (context) => renderCustomerRoute(context, options.browserAssets),
    );
  }
  app.get('/admin', (context) => renderAdminRoute(context, options.browserAssets));
  app.get('/admin/*', (context) => renderAdminRoute(context, options.browserAssets));

  return app;
}

function getBearerToken(headers: Headers): string | null {
  const authorization = headers.get('authorization')?.trim();

  if (authorization === undefined || authorization.length === 0) {
    return null;
  }

  const parts = authorization.split(/\s+/u);
  const [scheme, token] = parts;

  if (parts.length !== 2 || scheme?.toLowerCase() !== 'bearer' || token === undefined) {
    return null;
  }

  return token;
}

function createApiAuthMiddleware(
  apiAuthProvider: ApiAuthProvider | undefined,
): MiddlewareHandler<AppEnvironment> {
  return async (context, next) => {
    if (apiAuthProvider === undefined) {
      return context.json({ error: 'api_auth_not_configured' }, 503);
    }

    const apiAuth = await apiAuthProvider.authenticate({
      headers: context.req.raw.headers,
      method: context.req.method,
      url: new URL(context.req.url),
    });

    if (apiAuth === null) {
      return context.json(
        {
          error: 'unauthenticated_api_request',
        },
        401,
        {
          'www-authenticate': 'Bearer realm="api"',
        },
      );
    }

    context.set('apiAuth', apiAuth);
    await next();
  };
}

function createStreamAuthorizationCheck(
  apiAuthProvider: ApiAuthProvider | undefined,
  request: Request,
  initialAuth: AuthContext,
  permission: Permission,
): () => Promise<boolean> {
  return async () => {
    if (apiAuthProvider === undefined) {
      return false;
    }

    try {
      const refreshed = await apiAuthProvider.authenticate({
        headers: request.headers,
        method: request.method,
        url: new URL(request.url),
      });

      return refreshed !== null &&
        refreshed.tenantId === initialAuth.tenantId &&
        refreshed.projectId === initialAuth.projectId &&
        refreshed.principal.type === initialAuth.principal.type &&
        refreshed.principal.id === initialAuth.principal.id &&
        refreshed.permissions.includes(permission);
    } catch {
      return false;
    }
  };
}

function requireBrowserPermission(
  permission: string,
  error: string,
): MiddlewareHandler<AppEnvironment> {
  return async (context, next) => {
    const browserAuth = context.get('browserAuth');

    if (!browserAuth.permissions.includes(permission)) {
      return context.json({ error }, 403);
    }

    await next();
  };
}

async function renderCustomerRoute(
  context: Context<AppEnvironment>,
  browserAssets?: BrowserAssets,
): Promise<Response> {
  const browserAuth = context.get('browserAuth');
  const scriptNonce = createBrowserDocumentNonce();
  const stream = await renderCustomerDocumentStream(
    new URL(context.req.url).pathname,
    {
      tenantId: browserAuth.tenantId,
      projectId: browserAuth.projectId,
    },
    browserAssets,
    scriptNonce,
  );

  return new Response(stream, {
    headers: browserDocumentHeaders(scriptNonce),
  });
}

async function renderAdminRoute(
  context: Context<AppEnvironment>,
  browserAssets?: BrowserAssets,
): Promise<Response> {
  const scriptNonce = createBrowserDocumentNonce();
  const stream = await renderAdminDocumentStream(
    new URL(context.req.url).pathname,
    browserAssets,
    scriptNonce,
  );

  return new Response(stream, {
    headers: browserDocumentHeaders(scriptNonce),
  });
}

function createBrowserDocumentNonce(): string {
  return randomBytes(18).toString('base64url');
}

function browserDocumentHeaders(scriptNonce: string): Headers {
  return new Headers({
    'cache-control': 'no-store',
    'content-security-policy': [
      "default-src 'self'",
      `script-src 'self' 'nonce-${scriptNonce}'`,
      "style-src 'self'",
      "connect-src 'self'",
      "img-src 'self' data:",
      "font-src 'self'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join('; '),
    'content-type': 'text/html; charset=utf-8',
    'cross-origin-opener-policy': 'same-origin',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
  });
}

function createBrowserSecurityMiddleware(input: {
  readonly allowedOrigins: readonly string[];
  readonly browserAuthProvider: BrowserAuthProvider;
}): MiddlewareHandler<AppEnvironment> {
  return async (context, next) => {
    const originDecision = getBrowserOriginDecision(
      context.req.raw,
      input.allowedOrigins,
    );

    if (!originDecision.allowed) {
      return context.json(
        {
          error: 'browser_origin_not_allowed',
        },
        403,
      );
    }

    if (context.req.method === 'OPTIONS') {
      return createPreflightResponse(originDecision);
    }

    const browserAuth = await input.browserAuthProvider.authenticate({
      headers: context.req.raw.headers,
      method: context.req.method,
      url: new URL(context.req.url),
    });

    if (browserAuth === null) {
      if (shouldRedirectToLogin(context.req.raw)) {
        const requestUrl = new URL(context.req.url);
        const returnTo = `${requestUrl.pathname}${requestUrl.search}`;
        return context.redirect(`/login?next=${encodeURIComponent(returnTo)}`, 302);
      }

      return context.json(
        {
          error: 'unauthenticated_browser_session',
        },
        401,
        {
          'www-authenticate': 'HelixBrowserSession realm="admin"',
        },
      );
    }

    if (
      unsafeMethods.has(context.req.method) &&
      !hasValidCsrfToken(context.req.raw.headers, browserAuth)
    ) {
      return context.json(
        {
          error: 'invalid_csrf_token',
        },
        403,
      );
    }

    context.set('browserAuth', browserAuth);
    await next();
    applyCorsHeaders(context, originDecision);
  };
}

function toSessionResponse(authContext: BrowserAuthContext) {
  return {
    tenantId: authContext.tenantId,
    projectId: authContext.projectId,
    organizationId: authContext.organizationId,
    memberId: authContext.memberId,
    principal: authContext.principal,
    permissions: authContext.permissions,
    email: authContext.email ?? null,
    displayName: authContext.displayName ?? null,
  };
}

function shouldRedirectToLogin(request: Request): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return false;
  }

  return request.headers.get('accept')?.includes('text/html') ?? false;
}

function getBrowserOriginDecision(
  request: Request,
  allowedOrigins: readonly string[],
):
  | { readonly allowed: true; readonly origin: string | null }
  | { readonly allowed: false } {
  const origin = request.headers.get('origin');

  if (origin === null) {
    return { allowed: true, origin: null };
  }

  const requestOrigin = new URL(request.url).origin;

  if (origin === requestOrigin || allowedOrigins.includes(origin)) {
    return { allowed: true, origin };
  }

  return { allowed: false };
}

function createPreflightResponse(
  originDecision: { readonly allowed: true; readonly origin: string | null },
): Response {
  const headers = new Headers({
    'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    'access-control-allow-headers':
      'content-type,x-csrf-token,x-helix-mock-session',
    vary: 'Origin',
  });

  if (originDecision.origin !== null) {
    headers.set('access-control-allow-origin', originDecision.origin);
  }

  return new Response(null, {
    headers,
    status: 204,
  });
}

function applyCorsHeaders(
  context: Context<AppEnvironment>,
  originDecision: { readonly allowed: true; readonly origin: string | null },
): void {
  if (originDecision.origin === null) {
    return;
  }

  context.res.headers.set('access-control-allow-origin', originDecision.origin);
  context.res.headers.append('vary', 'Origin');
}

class NoopSecurityAuditSink implements SecurityAuditSink {
  async record(): Promise<void> {
    return;
  }
}

function toAuthContext(browserAuth: BrowserAuthContext): AuthContext {
  return {
    tenantId: browserAuth.tenantId,
    projectId: browserAuth.projectId,
    principal: browserAuth.principal,
    permissions: [...browserAuth.permissions] as Permission[],
  };
}

interface AdminJobDetail {
  readonly jobId: string;
  readonly attempts: readonly ReturnType<typeof toAdminAttemptSummary>[];
  readonly leases: readonly ReturnType<typeof toAdminLeaseSummary>[];
}

function toAdminJobSummary(job: JobRecord, details: readonly AdminJobDetail[]) {
  const detail = details.find((candidate) => candidate.jobId === job.id);
  const latestFailure = detail?.attempts
    .slice()
    .reverse()
    .find((attempt) => attempt.state === 'failed') ?? null;

  return {
    id: job.id,
    state: job.state,
    priority: job.priority,
    maxAttempts: job.maxAttempts,
    attemptCount: job.attemptCount,
    readyAt: job.readyAt,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    finishedAt: job.finishedAt,
    latestFailureCode: latestFailure?.failureCode ?? null,
    latestFailureMessage: null,
  };
}

function toAdminJobDetail(history: {
  readonly job: JobRecord;
  readonly attempts: readonly JobAttemptRecord[];
  readonly leases: readonly JobLeaseRecord[];
}): AdminJobDetail {
  return {
    jobId: history.job.id,
    attempts: history.attempts.map(toAdminAttemptSummary),
    leases: history.leases.map(toAdminLeaseSummary),
  };
}

function toAdminAttemptSummary(attempt: JobAttemptRecord) {
  return {
    id: attempt.id,
    jobId: attempt.jobId,
    attemptNumber: attempt.attemptNumber,
    state: attempt.state,
    agentId: attempt.agentId,
    startedAt: attempt.startedAt,
    finishedAt: attempt.finishedAt,
    failureCode: attempt.failureCode,
    failureMessage: null,
  };
}

function toAdminLeaseSummary(lease: JobLeaseRecord) {
  return {
    id: lease.id,
    jobId: lease.jobId,
    attemptId: lease.attemptId,
    agentId: lease.agentId,
    state: lease.state,
    acquiredAt: lease.acquiredAt,
    expiresAt: lease.expiresAt,
    lastHeartbeatAt: lease.lastHeartbeatAt,
    releasedAt: lease.releasedAt,
    expiredAt: lease.expiredAt,
    canceledAt: lease.canceledAt,
  };
}

function toAdminOpsTimelineItem(row: RuntimeEventStoreRow) {
  return {
    sequence: row.sequence,
    eventId: row.eventId,
    type: row.eventType,
    status: readStringPayloadField(row.payload, 'state') ?? readStatusFromEventType(row.eventType),
    jobId: readStringPayloadField(row.payload, 'jobId'),
    workflowId: readStringPayloadField(row.payload, 'workflowId'),
    runId: readStringPayloadField(row.payload, 'runId'),
    stepId: readStringPayloadField(row.payload, 'stepId'),
    occurredAt: row.occurredAt.toISOString(),
    recordedAt: row.recordedAt.toISOString(),
    cursor: row.cursor,
  };
}

function readStringPayloadField(payload: Record<string, unknown>, field: string): string | null {
  const value = payload[field];

  return typeof value === 'string' ? value : null;
}

function readStatusFromEventType(eventType: string): string {
  if (eventType.includes('failed')) {
    return 'failed';
  }

  if (eventType.includes('completed')) {
    return 'completed';
  }

  if (eventType.includes('running')) {
    return 'running';
  }

  return 'recorded';
}

function toCustomRoleResponse(record: CustomRoleRecord) {
  return {
    id: record.id,
    tenantId: record.tenantId,
    slug: record.slug,
    name: record.name,
    permissions: [...record.permissions],
    disabledAt: record.disabledAt?.toISOString() ?? null,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

async function readJsonObject(
  context: Context<AppEnvironment>,
): Promise<
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly error: string }
> {
  let body: unknown;

  try {
    body = await context.req.json();
  } catch {
    return { ok: false, error: 'invalid_json' };
  }

  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'invalid_request_body' };
  }

  return { ok: true, value: body as Record<string, unknown> };
}

function getStringField(body: Record<string, unknown>, field: string): string {
  const value = body[field];

  if (typeof value !== 'string') {
    throw new CustomRoleValidationError(`${field} must be a string.`);
  }

  return value;
}

function getStringArrayField(body: Record<string, unknown>, field: string): readonly string[] {
  const value = body[field];

  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new CustomRoleValidationError(`${field} must be a string array.`);
  }

  return value as string[];
}

function getRequiredString(body: Record<string, unknown>, field: string): string {
  const value = body[field];

  if (typeof value !== 'string') {
    throw new LocalAuthValidationError(`${field} must be a string.`);
  }

  return value;
}

function getPermissionArray(
  body: Record<string, unknown>,
  field: string,
): Permission[] {
  const value = body[field];

  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new LocalAuthValidationError(`${field} must be a string array.`);
  }

  return value as Permission[];
}

function toLocalUserResponse(user: {
  readonly id: string;
  readonly email: string;
  readonly displayName: string;
  readonly disabledAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}) {
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    disabledAt: user.disabledAt?.toISOString() ?? null,
    createdAt: user.createdAt.toISOString(),
    updatedAt: user.updatedAt.toISOString(),
  };
}

function handleLocalAuthAdminError(
  context: Context<AppEnvironment>,
  error: unknown,
): Response {
  if (error instanceof AuthorizationError) {
    return context.json({ error: error.reason }, 403);
  }

  if (error instanceof LocalUserAlreadyExistsError) {
    return context.json({ error: 'local_user_already_exists' }, 409);
  }

  if (error instanceof LocalAuthValidationError || error instanceof PasswordValidationError) {
    return context.json({ error: 'invalid_local_user' }, 400);
  }

  throw error;
}

function toProjectApiKeyResponse(record: ProjectApiKeyRecord) {
  return {
    id: record.id,
    name: record.name,
    keyPrefix: record.keyPrefix,
    permissions: record.permissions,
    revokedAt: record.revokedAt?.toISOString() ?? null,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

function toAgentResponse(record: AgentRecord) {
  return {
    id: record.id,
    name: record.name,
    credentialPrefix: record.credentialPrefix,
    permissions: record.permissions,
    revokedAt: record.revokedAt?.toISOString() ?? null,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

function handleMachineCredentialAdminError(
  context: Context<AppEnvironment>,
  error: unknown,
): Response {
  if (error instanceof AuthorizationError) {
    return context.json({ error: error.reason }, 403);
  }

  if (
    error instanceof ProjectApiKeyValidationError ||
    error instanceof AgentValidationError ||
    error instanceof LocalAuthValidationError
  ) {
    return context.json({ error: 'invalid_machine_credential_request' }, 400);
  }

  throw error;
}

function parseMetadataFilters(query: Record<string, string>): Readonly<Record<string, string>> | null {
  const filters: Record<string, string> = {};

  for (const [key, value] of Object.entries(query)) {
    if (!key.startsWith('metadata.')) {
      continue;
    }

    const metadataKey = key.slice('metadata.'.length);

    if (metadataKey.trim().length === 0 || value.trim().length === 0) {
      return null;
    }

    filters[metadataKey] = value;
  }

  return filters;
}

function parsePositiveIntegerQuery(value: string | null, defaultValue: number, maxValue: number): number | null {
  if (value === null) {
    return defaultValue;
  }

  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= maxValue ? parsed : null;
}

function handleScheduleApiError(
  context: Context<AppEnvironment>,
  error: unknown,
): Response {
  if (error instanceof AuthorizationError) {
    return context.json({ error: error.reason }, 403);
  }

  throw error;
}

function handleWorkflowApiError(
  context: Context<AppEnvironment>,
  error: unknown,
): Response {
  if (error instanceof AuthorizationError) {
    return context.json({ error: error.reason }, 403);
  }

  if (error instanceof WorkflowVersionNotFoundError) {
    return context.json({ error: 'workflow_version_not_found' }, 404);
  }

  if (error instanceof WorkflowRunIdempotencyConflictError) {
    return context.json({ error: 'idempotency_conflict' }, 409);
  }

  if (error instanceof WorkflowGraphValidationError) {
    return context.json({ error: 'invalid_workflow_graph', details: error.details }, 400);
  }

  throw error;
}

function handleProcessorApiError(
  context: Context<AppEnvironment>,
  error: unknown,
): Response {
  if (error instanceof AuthorizationError) {
    return context.json({ error: error.reason }, 403);
  }

  if (error instanceof ProcessorAgentRequiredError) {
    return context.json({ error: 'agent_token_required' }, 403);
  }

  if (error instanceof ProcessorRegistrationNotFoundError) {
    return context.json({ error: 'processor_not_found' }, 404);
  }

  throw error;
}

function handleJobApiError(
  context: Context<AppEnvironment>,
  error: unknown,
): Response {
  if (error instanceof AuthorizationError) {
    return context.json({ error: error.reason }, 403);
  }

  if (error instanceof AgentClaimRequiredError) {
    return context.json({ error: 'agent_token_required' }, 403);
  }

  if (error instanceof StaleJobAttemptError) {
    return context.json({ error: 'stale_attempt' }, 409);
  }

  if (error instanceof Error && error.message.includes('idempotencyKey')) {
    return context.json({ error: 'invalid_idempotency_key' }, 400);
  }

  throw error;
}

function handleCustomRoleError(
  context: Context<AppEnvironment>,
  error: unknown,
): Response {
  if (error instanceof AuthorizationError) {
    return context.json({ error: error.reason }, 403);
  }

  if (error instanceof CustomRolePrivilegeEscalationError) {
    return context.json({ error: 'permission_privilege_escalation' }, 403);
  }

  if (error instanceof CustomRoleValidationError) {
    return context.json({ error: 'invalid_custom_role', message: error.message }, 400);
  }

  if (error instanceof DuplicateCustomRoleSlugError) {
    return context.json({ error: 'custom_role_slug_exists' }, 409);
  }

  if (error instanceof CustomRoleNotFoundError) {
    return context.json({ error: 'custom_role_not_found' }, 404);
  }

  throw error;
}
