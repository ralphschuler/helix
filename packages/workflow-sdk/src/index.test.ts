import { describe, expect, it } from 'vitest';

import {
  WorkflowDagBuilder,
  WorkflowGraphValidationError,
  assertValidWorkflowGraph,
  validateWorkflowGraph,
} from './index.js';

describe('WorkflowDagBuilder', () => {
  it('builds a typed fan-in DAG in the graph shape accepted by Helix v1', () => {
    const graph = new WorkflowDagBuilder()
      .job('prepare-copy')
      .job('prepare-image')
      .join('assets-ready')
      .approval('editor-approval')
      .completion('published')
      .dependsOn('assets-ready', 'prepare-copy', 'prepare-image')
      .connect('assets-ready', 'editor-approval')
      .connect('editor-approval', 'published')
      .build();

    expect(graph).toEqual({
      nodes: [
        { id: 'prepare-copy', type: 'job' },
        { id: 'prepare-image', type: 'job' },
        { id: 'assets-ready', type: 'join' },
        { id: 'editor-approval', type: 'approval' },
        { id: 'published', type: 'completion' },
      ],
      edges: [
        { from: 'prepare-copy', to: 'assets-ready' },
        { from: 'prepare-image', to: 'assets-ready' },
        { from: 'assets-ready', to: 'editor-approval' },
        { from: 'editor-approval', to: 'published' },
      ],
    });
    expect(validateWorkflowGraph(graph)).toEqual({ valid: true });
  });

  it('supports every v1 wait/control step and serializes Date timers', () => {
    const graph = new WorkflowDagBuilder()
      .waitForSignal('wait')
      .timer('timer', new Date('2026-05-15T13:00:00.000Z'))
      .pause('pause')
      .approval('approval')
      .completion('done')
      .connect('wait', 'timer')
      .connect('timer', 'pause')
      .connect('pause', 'approval')
      .connect('approval', 'done')
      .build();

    expect(graph.nodes[1]).toEqual({
      id: 'timer',
      type: 'timer',
      wakeAt: '2026-05-15T13:00:00.000Z',
    });
  });

  it.each([
    {
      name: 'cycles',
      graph: {
        nodes: [{ id: 'a' }, { id: 'b' }],
        edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }],
      },
      issue: 'cycle detected',
    },
    {
      name: 'missing nodes',
      graph: { nodes: [{ id: 'a' }], edges: [{ from: 'a', to: 'missing' }] },
      issue: 'missing node',
    },
    {
      name: 'invalid joins',
      graph: {
        nodes: [{ id: 'a' }, { id: 'join', type: 'join' }],
        edges: [{ from: 'a', to: 'join' }],
      },
      issue: 'at least two incoming dependencies',
    },
    {
      name: 'invalid timers',
      graph: { nodes: [{ id: 'timer', type: 'timer' }], edges: [] },
      issue: 'ISO wakeAt timestamp',
    },
    {
      name: 'unsupported node types',
      graph: { nodes: [{ id: 'dynamic', type: 'runtime' }], edges: [] },
      issue: 'unsupported step type',
    },
  ])('rejects $name locally', ({ graph, issue }) => {
    const result = validateWorkflowGraph(graph);
    expect(result.valid).toBe(false);

    if (!result.valid) {
      expect(result.issues.some((message) => message.includes(issue))).toBe(true);
    }

    expect(() => assertValidWorkflowGraph(graph)).toThrow(WorkflowGraphValidationError);
  });

  it('validates imported graphs before extending them', () => {
    const builder = WorkflowDagBuilder.from({
      nodes: [{ id: 'start', type: 'job' }],
      edges: [],
    });

    expect(builder.completion('done').connect('start', 'done').build()).toEqual({
      nodes: [{ id: 'start', type: 'job' }, { id: 'done', type: 'completion' }],
      edges: [{ from: 'start', to: 'done' }],
    });
  });
});
