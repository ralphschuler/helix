import {
  workflowStepTypeSchema,
  type CreateWorkflowRequest,
  type WorkflowStepType,
} from '@helix/contracts';

export interface WorkflowEdge {
  readonly from: string;
  readonly to: string;
}

interface WorkflowNodeBase {
  readonly id: string;
}

export interface JobWorkflowNode extends WorkflowNodeBase {
  readonly type: 'job';
}

export interface WaitSignalWorkflowNode extends WorkflowNodeBase {
  readonly type: 'wait_signal';
}

export interface ApprovalWorkflowNode extends WorkflowNodeBase {
  readonly type: 'approval';
}

export interface TimerWorkflowNode extends WorkflowNodeBase {
  readonly type: 'timer';
  readonly wakeAt: string;
}

export interface PauseWorkflowNode extends WorkflowNodeBase {
  readonly type: 'pause';
}

export interface JoinWorkflowNode extends WorkflowNodeBase {
  readonly type: 'join';
}

export interface CompletionWorkflowNode extends WorkflowNodeBase {
  readonly type: 'completion';
}

export type WorkflowNode =
  | JobWorkflowNode
  | WaitSignalWorkflowNode
  | ApprovalWorkflowNode
  | TimerWorkflowNode
  | PauseWorkflowNode
  | JoinWorkflowNode
  | CompletionWorkflowNode;

export type WorkflowGraph = Record<string, unknown> & {
  readonly nodes: readonly WorkflowNode[];
  readonly edges: readonly WorkflowEdge[];
};

export type WorkflowDraftGraph = CreateWorkflowRequest['draftGraph'];

export type WorkflowValidationResult =
  | { readonly valid: true }
  | { readonly valid: false; readonly issues: readonly string[] };

export class WorkflowGraphValidationError extends Error {
  constructor(readonly issues: readonly string[]) {
    super(`Invalid workflow graph: ${issues.join('; ')}`);
    this.name = 'WorkflowGraphValidationError';
  }
}

export class WorkflowDagBuilder {
  private readonly nodes: WorkflowNode[] = [];
  private readonly edges: WorkflowEdge[] = [];

  static from(graph: WorkflowDraftGraph): WorkflowDagBuilder {
    const parsed = parseGraph(graph);
    assertValidWorkflowGraph(graph);
    const builder = new WorkflowDagBuilder();

    for (const node of parsed.nodes) {
      builder.add(node);
    }

    for (const edge of parsed.edges) {
      builder.connect(edge.from, edge.to);
    }

    return builder;
  }

  add(node: WorkflowNode): this {
    this.nodes.push(cloneNode(node));
    return this;
  }

  job(id: string): this {
    return this.add({ id, type: 'job' });
  }

  waitForSignal(id: string): this {
    return this.add({ id, type: 'wait_signal' });
  }

  approval(id: string): this {
    return this.add({ id, type: 'approval' });
  }

  timer(id: string, wakeAt: string | Date): this {
    return this.add({
      id,
      type: 'timer',
      wakeAt: wakeAt instanceof Date && !Number.isNaN(wakeAt.valueOf())
        ? wakeAt.toISOString()
        : String(wakeAt),
    });
  }

  pause(id: string): this {
    return this.add({ id, type: 'pause' });
  }

  join(id: string): this {
    return this.add({ id, type: 'join' });
  }

  completion(id: string): this {
    return this.add({ id, type: 'completion' });
  }

  connect(from: string, to: string): this {
    this.edges.push({ from, to });
    return this;
  }

  dependsOn(stepId: string, ...dependencyStepIds: readonly string[]): this {
    for (const dependencyStepId of dependencyStepIds) {
      this.connect(dependencyStepId, stepId);
    }

    return this;
  }

  validate(): WorkflowValidationResult {
    return validateWorkflowGraph(this.snapshot());
  }

  build(): WorkflowGraph {
    const graph = this.snapshot();
    assertValidWorkflowGraph(graph);
    return graph;
  }

  private snapshot(): WorkflowGraph {
    return {
      nodes: this.nodes.map(cloneNode),
      edges: this.edges.map((edge) => ({ ...edge })),
    };
  }
}

export function validateWorkflowGraph(graph: unknown): WorkflowValidationResult {
  const issues: string[] = [];
  const parsed = parseGraph(graph, issues);

  if (issues.length > 0) {
    return { valid: false, issues };
  }

  const nodeIds = new Set<string>();
  const inboundCounts = new Map<string, number>();
  const adjacency = new Map<string, string[]>();

  for (const node of parsed.nodes) {
    if (nodeIds.has(node.id)) {
      issues.push(`duplicate node id '${node.id}'`);
    }

    nodeIds.add(node.id);
    inboundCounts.set(node.id, 0);
    adjacency.set(node.id, []);

    if (node.type === 'timer' && Number.isNaN(Date.parse(node.wakeAt))) {
      issues.push(`timer step '${node.id}' must have an ISO wakeAt timestamp`);
    }
  }

  for (const edge of parsed.edges) {
    if (!nodeIds.has(edge.from)) {
      issues.push(
        `missing node '${edge.from}' referenced by edge from '${edge.from}' to '${edge.to}'`,
      );
      continue;
    }

    if (!nodeIds.has(edge.to)) {
      issues.push(
        `missing node '${edge.to}' referenced by edge from '${edge.from}' to '${edge.to}'`,
      );
      continue;
    }

    adjacency.get(edge.from)?.push(edge.to);
    inboundCounts.set(edge.to, (inboundCounts.get(edge.to) ?? 0) + 1);
  }

  for (const node of parsed.nodes) {
    if (node.type === 'join' && (inboundCounts.get(node.id) ?? 0) < 2) {
      issues.push(`join step '${node.id}' must have at least two incoming dependencies`);
    }
  }

  const cycle = findCycle(adjacency);

  if (cycle !== null) {
    issues.push(`cycle detected: ${cycle.join(' -> ')}`);
  }

  return issues.length === 0 ? { valid: true } : { valid: false, issues };
}

export function assertValidWorkflowGraph(graph: unknown): asserts graph is WorkflowGraph {
  const result = validateWorkflowGraph(graph);

  if (!result.valid) {
    throw new WorkflowGraphValidationError(result.issues);
  }
}

interface ParsedGraph {
  readonly nodes: WorkflowNode[];
  readonly edges: WorkflowEdge[];
}

function parseGraph(graph: unknown, issues: string[] = []): ParsedGraph {
  if (!isRecord(graph)) {
    issues.push('graph must be an object');
    return { nodes: [], edges: [] };
  }

  return {
    nodes: readNodes(graph.nodes, issues),
    edges: readEdges(graph.edges, issues),
  };
}

function readNodes(value: unknown, issues: string[]): WorkflowNode[] {
  if (!Array.isArray(value)) {
    issues.push('nodes must be an array');
    return [];
  }

  return value.flatMap((node, index): WorkflowNode[] => {
    if (!isRecord(node)) {
      issues.push(`node at index ${index} must be an object`);
      return [];
    }

    if (typeof node.id !== 'string' || node.id.trim().length === 0) {
      issues.push(`node at index ${index} must have a non-blank string id`);
      return [];
    }

    const type = node.type === undefined ? 'job' : node.type;
    const parsedType = workflowStepTypeSchema.safeParse(type);

    if (!parsedType.success) {
      if (typeof type !== 'string') {
        issues.push(`node '${node.id}' type must be a string when provided`);
      } else {
        issues.push(`unsupported step type '${type}' on node '${node.id}'`);
      }
      return [];
    }

    return [toWorkflowNode(node.id, parsedType.data, node.wakeAt, issues)];
  });
}

function toWorkflowNode(
  id: string,
  type: WorkflowStepType,
  wakeAt: unknown,
  issues: string[],
): WorkflowNode {
  if (type === 'timer') {
    if (typeof wakeAt !== 'string') {
      issues.push(`timer step '${id}' must have an ISO wakeAt timestamp`);
      return { id, type, wakeAt: '' };
    }

    return { id, type, wakeAt };
  }

  return { id, type };
}

function readEdges(value: unknown, issues: string[]): WorkflowEdge[] {
  if (!Array.isArray(value)) {
    issues.push('edges must be an array');
    return [];
  }

  return value.flatMap((edge, index): WorkflowEdge[] => {
    if (!isRecord(edge)) {
      issues.push(`edge at index ${index} must be an object`);
      return [];
    }

    if (typeof edge.from !== 'string' || edge.from.trim().length === 0) {
      issues.push(`edge at index ${index} must have a non-blank string from node id`);
      return [];
    }

    if (typeof edge.to !== 'string' || edge.to.trim().length === 0) {
      issues.push(`edge at index ${index} must have a non-blank string to node id`);
      return [];
    }

    return [{ from: edge.from, to: edge.to }];
  });
}

function findCycle(adjacency: ReadonlyMap<string, readonly string[]>): readonly string[] | null {
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const path: string[] = [];

  const visit = (nodeId: string): readonly string[] | null => {
    if (visiting.has(nodeId)) {
      const cycleStart = path.indexOf(nodeId);
      return [...path.slice(cycleStart), nodeId];
    }

    if (visited.has(nodeId)) {
      return null;
    }

    visiting.add(nodeId);
    path.push(nodeId);

    for (const next of adjacency.get(nodeId) ?? []) {
      const cycle = visit(next);

      if (cycle !== null) {
        return cycle;
      }
    }

    path.pop();
    visiting.delete(nodeId);
    visited.add(nodeId);
    return null;
  };

  for (const nodeId of adjacency.keys()) {
    const cycle = visit(nodeId);

    if (cycle !== null) {
      return cycle;
    }
  }

  return null;
}

function cloneNode(node: WorkflowNode): WorkflowNode {
  return node.type === 'timer' ? { ...node } : { id: node.id, type: node.type };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export const workspaceName = '@helix/workflow-sdk';
