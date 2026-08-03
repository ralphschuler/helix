import { describe, expect, it } from 'vitest';
import type { AuthContext } from '@helix/contracts';

import { InMemoryJobRepository, JobService } from './features/jobs/job-service.js';
import {
  InMemoryWorkflowRepository,
  WorkflowService,
} from './features/workflows/workflow-service.js';

const tenantId = '01890f42-98c4-7cc3-8a5e-0c567f1d3a77';
const projectId = '01890f42-98c4-7cc3-9a5e-0c567f1d3a78';

const workflowAuth: AuthContext = {
  tenantId,
  projectId,
  principal: { type: 'api_key', id: 'project-api-key-1' },
  permissions: [
    'workflows:create',
    'workflows:read',
    'workflows:update',
    'workflows:publish',
    'workflows:start',
  ],
};

function createIdGenerator(ids: readonly string[]): () => string {
  let index = 0;

  return () => {
    const id = ids[index];

    if (id === undefined) {
      throw new Error('No test ID left.');
    }

    index += 1;
    return id;
  };
}

describe('workflow recovery', () => {
  it('resumes persisted ready steps after restart without duplicating completed work or run events', async () => {
    const workflowRepository = new InMemoryWorkflowRepository();
    const jobRepository = new InMemoryJobRepository();
    const jobService = new JobService({
      generateId: createIdGenerator([
        '01890f42-98c4-7cc3-bb5e-0c567f1d3d10',
        '01890f42-98c4-7cc3-bb5e-0c567f1d3d11',
        '01890f42-98c4-7cc3-bb5e-0c567f1d3d12',
      ]),
      now: () => new Date('2026-05-15T13:00:00.000Z'),
      repository: jobRepository,
    });
    const createWorkflowService = () => new WorkflowService({
      generateId: createIdGenerator([
        '01890f42-98c4-7cc3-aa5e-0c567f1d3d10',
        '01890f42-98c4-7cc3-aa5e-0c567f1d3d11',
        '01890f42-98c4-7cc3-aa5e-0c567f1d3d12',
      ]),
      jobActivator: async ({ idempotencyKey, request, scope }) => jobService.createJob(
        { ...workflowAuth, permissions: [...workflowAuth.permissions, 'jobs:create'] },
        { ...scope, idempotencyKey, request },
      ),
      now: () => new Date('2026-05-15T13:00:00.000Z'),
      repository: workflowRepository,
    });
    const firstRuntime = createWorkflowService();
    const workflow = await firstRuntime.createWorkflow(workflowAuth, {
      tenantId,
      projectId,
      request: {
        slug: 'workflow-recovery',
        name: 'Workflow Recovery',
        draftGraph: {
          nodes: [
            { id: 'start', type: 'job' },
            { id: 'branch-a', type: 'job' },
            { id: 'branch-b', type: 'job' },
          ],
          edges: [
            { from: 'start', to: 'branch-a' },
            { from: 'start', to: 'branch-b' },
          ],
        },
      },
    });
    await firstRuntime.publishWorkflow(workflowAuth, { tenantId, projectId, workflowId: workflow.id });
    const started = await firstRuntime.startRun(workflowAuth, {
      tenantId,
      projectId,
      workflowId: workflow.id,
      idempotencyKey: 'workflow-run:recovery-1',
      request: {},
    });
    const runId = started?.run.id ?? '';

    await workflowRepository.updateStep({
      tenantId,
      projectId,
      runId,
      stepId: 'start',
      state: 'completed',
      updatedAt: '2026-05-15T13:01:00.000Z',
    });
    const runEventCountBeforeRecovery = workflowRepository.runtimeEvents.length;

    const restartedRuntime = createWorkflowService();
    await restartedRuntime.resumeRun(workflowAuth, { tenantId, projectId, workflowId: workflow.id, runId });
    await restartedRuntime.resumeRun(workflowAuth, { tenantId, projectId, workflowId: workflow.id, runId });

    expect(workflowRepository.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ stepId: 'start', state: 'completed', jobId: '01890f42-98c4-7cc3-bb5e-0c567f1d3d10' }),
      expect.objectContaining({ stepId: 'branch-a', state: 'running', jobId: '01890f42-98c4-7cc3-bb5e-0c567f1d3d11' }),
      expect.objectContaining({ stepId: 'branch-b', state: 'running', jobId: '01890f42-98c4-7cc3-bb5e-0c567f1d3d12' }),
    ]));
    expect(jobRepository.jobs.map((job) => job.idempotencyKey)).toEqual([
      `workflow-step:${runId}:start`,
      `workflow-step:${runId}:branch-a`,
      `workflow-step:${runId}:branch-b`,
    ]);
    expect(jobRepository.runtimeEvents.map((event) => event.eventType)).toEqual([
      'job.created',
      'job.ready',
      'job.created',
      'job.ready',
      'job.created',
      'job.ready',
    ]);
    expect(workflowRepository.runtimeEvents).toHaveLength(runEventCountBeforeRecovery);
  });

  it('completes a run after every step completes and keeps duplicate job completion safe', async () => {
    const workflowRepository = new InMemoryWorkflowRepository();
    const jobRepository = new InMemoryJobRepository();
    const jobService = new JobService({ repository: jobRepository });
    const service = new WorkflowService({
      repository: workflowRepository,
      jobActivator: async ({ idempotencyKey, request, scope }) => jobService.createJob(
        { ...workflowAuth, permissions: [...workflowAuth.permissions, 'jobs:create'] },
        { ...scope, idempotencyKey, request },
      ),
    });
    const workflow = await service.createWorkflow(workflowAuth, {
      tenantId,
      projectId,
      request: {
        slug: 'terminal-completion',
        name: 'Terminal Completion',
        draftGraph: {
          nodes: [
            { id: 'work', type: 'job' },
            { id: 'done', type: 'completion' },
          ],
          edges: [{ from: 'work', to: 'done' }],
        },
      },
    });
    await service.publishWorkflow(workflowAuth, { tenantId, projectId, workflowId: workflow.id });
    const started = await service.startRun(workflowAuth, {
      tenantId,
      projectId,
      workflowId: workflow.id,
      idempotencyKey: 'workflow-run:terminal-completion',
      request: {},
    });
    const runId = started?.run.id ?? '';
    const jobId = workflowRepository.steps.find((step) => step.stepId === 'work')?.jobId ?? '';
    const completion = {
      tenantId,
      projectId,
      workflowId: workflow.id,
      runId,
      stepId: 'work',
      completedJobId: jobId,
    } as const;

    await service.completeStep(workflowAuth, completion);
    await service.completeStep(workflowAuth, completion);

    expect(workflowRepository.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ stepId: 'work', state: 'completed' }),
      expect.objectContaining({ stepId: 'done', state: 'completed' }),
    ]));
    expect(workflowRepository.runs).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: runId, state: 'completed' }),
    ]));
    await expect(service.recoverActiveRuns(workflowAuth, { tenantId, projectId })).resolves.toEqual({
      inspected: 0,
      completed: 0,
      failed: 0,
    });
  });

  it('reconciles a completed job when completion wins the race before step binding', async () => {
    const workflowRepository = new InMemoryWorkflowRepository();
    const jobRepository = new InMemoryJobRepository();
    const jobService = new JobService({ repository: jobRepository });
    const earlyCompletionResults: { readonly matched: boolean; readonly duplicate: boolean }[] = [];
    const service = new WorkflowService({
      repository: workflowRepository,
      jobActivator: async ({ idempotencyKey, request, scope }) => {
        const result = await jobService.createJob(
          { ...workflowAuth, permissions: [...workflowAuth.permissions, 'jobs:create'] },
          { ...scope, idempotencyKey, request },
        );

        workflowRepository.terminalCompletedJobIds.add(result.job.id);
        earlyCompletionResults.push(await service.completeBoundJob(workflowAuth, {
          tenantId: scope.tenantId,
          projectId: scope.projectId,
          jobId: result.job.id,
        }));
        return result;
      },
    });
    const workflow = await service.createWorkflow(workflowAuth, {
      tenantId,
      projectId,
      request: {
        slug: 'completed-before-binding',
        name: 'Completed Before Binding',
        draftGraph: {
          nodes: [
            { id: 'work', type: 'job' },
            { id: 'done', type: 'completion' },
          ],
          edges: [{ from: 'work', to: 'done' }],
        },
      },
    });
    await service.publishWorkflow(workflowAuth, { tenantId, projectId, workflowId: workflow.id });
    const started = await service.startRun(workflowAuth, {
      tenantId,
      projectId,
      workflowId: workflow.id,
      idempotencyKey: 'workflow-run:completed-before-binding',
      request: {},
    });
    const runId = started?.run.id ?? '';

    expect(earlyCompletionResults).toEqual([{ matched: false, duplicate: false }]);
    expect(workflowRepository.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ stepId: 'work', state: 'running', jobId: expect.any(String) }),
    ]));

    await expect(service.recoverActiveRuns(workflowAuth, { tenantId, projectId })).resolves.toEqual({
      inspected: 1,
      completed: 1,
      failed: 0,
    });
    expect(workflowRepository.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ stepId: 'work', state: 'completed' }),
      expect.objectContaining({ stepId: 'done', state: 'completed' }),
    ]));
    expect(workflowRepository.runs).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: runId, state: 'completed' }),
    ]));
  });

  it('fails an active run when its bound job reaches a terminal failed state', async () => {
    const workflowRepository = new InMemoryWorkflowRepository();
    const jobRepository = new InMemoryJobRepository();
    const jobService = new JobService({ repository: jobRepository });
    const service = new WorkflowService({
      repository: workflowRepository,
      jobActivator: async ({ idempotencyKey, request, scope }) => jobService.createJob(
        { ...workflowAuth, permissions: [...workflowAuth.permissions, 'jobs:create'] },
        { ...scope, idempotencyKey, request },
      ),
    });
    const workflow = await service.createWorkflow(workflowAuth, {
      tenantId,
      projectId,
      request: {
        slug: 'terminal-failure',
        name: 'Terminal Failure',
        draftGraph: { nodes: [{ id: 'work', type: 'job' }], edges: [] },
      },
    });
    await service.publishWorkflow(workflowAuth, { tenantId, projectId, workflowId: workflow.id });
    const started = await service.startRun(workflowAuth, {
      tenantId,
      projectId,
      workflowId: workflow.id,
      idempotencyKey: 'workflow-run:terminal-failure',
      request: {},
    });
    const runId = started?.run.id ?? '';
    const jobId = workflowRepository.steps.find((step) => step.stepId === 'work')?.jobId;

    if (jobId === null || jobId === undefined) {
      throw new Error('Expected the workflow job to be bound.');
    }

    workflowRepository.terminalFailedJobIds.add(jobId);

    await expect(service.recoverActiveRuns(workflowAuth, { tenantId, projectId })).resolves.toEqual({
      inspected: 1,
      completed: 0,
      failed: 1,
    });
    expect(workflowRepository.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ stepId: 'work', state: 'failed', jobId }),
    ]));
    expect(workflowRepository.runs).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: runId, state: 'failed' }),
    ]));
  });

  it('activates source approval, completion, pause, and persisted join steps', async () => {
    const repository = new InMemoryWorkflowRepository();
    const service = new WorkflowService({ repository });
    const createAndStart = async (slug: string, type: 'approval' | 'completion' | 'pause') => {
      const workflow = await service.createWorkflow(workflowAuth, {
        tenantId,
        projectId,
        request: {
          slug,
          name: slug,
          draftGraph: { nodes: [{ id: slug, type }], edges: [] },
        },
      });
      await service.publishWorkflow(workflowAuth, { tenantId, projectId, workflowId: workflow.id });
      const started = await service.startRun(workflowAuth, {
        tenantId,
        projectId,
        workflowId: workflow.id,
        idempotencyKey: `workflow-run:${slug}`,
        request: {},
      });
      return { workflow, runId: started?.run.id ?? '' };
    };
    const approval = await createAndStart('approval-source', 'approval');
    const completion = await createAndStart('completion-source', 'completion');
    const pause = await createAndStart('pause-source', 'pause');

    expect(repository.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ runId: approval.runId, stepId: 'approval-source', state: 'waiting_for_approval' }),
      expect.objectContaining({ runId: completion.runId, stepId: 'completion-source', state: 'completed' }),
      expect.objectContaining({ runId: pause.runId, stepId: 'pause-source', state: 'running' }),
    ]));
    expect(repository.runs).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: completion.runId, state: 'completed' }),
      expect.objectContaining({ id: pause.runId, state: 'paused' }),
    ]));

    const resumed = await service.resumeRun(workflowAuth, {
      tenantId,
      projectId,
      workflowId: pause.workflow.id,
      runId: pause.runId,
    });
    expect(resumed?.state).toBe('completed');

    const joinRun = {
      id: '01890f42-98c4-7cc3-aa5e-0c567f1d3e01',
      tenantId,
      projectId,
      workflowId: '01890f42-98c4-7cc3-aa5e-0c567f1d3e02',
      workflowVersionId: '01890f42-98c4-7cc3-aa5e-0c567f1d3e03',
      state: 'queued',
      idempotencyKey: 'workflow-run:persisted-source-join',
      createdAt: '2026-05-15T13:00:00.000Z',
      updatedAt: '2026-05-15T13:00:00.000Z',
    } as const;
    await repository.createRun({
      run: joinRun,
      steps: [{
        id: '01890f42-98c4-7cc3-aa5e-0c567f1d3e04',
        tenantId,
        projectId,
        workflowId: joinRun.workflowId,
        workflowVersionId: joinRun.workflowVersionId,
        runId: joinRun.id,
        stepId: 'persisted-source-join',
        type: 'join',
        state: 'pending',
        jobId: null,
        metadata: {},
        createdAt: joinRun.createdAt,
        updatedAt: joinRun.updatedAt,
      }],
      dependencies: [],
      events: [],
      outbox: [],
    });

    await service.recoverActiveRuns(workflowAuth, { tenantId, projectId });

    expect(repository.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ runId: joinRun.id, stepId: 'persisted-source-join', state: 'completed' }),
    ]));
    expect(repository.runs).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: joinRun.id, state: 'completed' }),
    ]));
  });
});
