# `@helix/workflow-sdk`

Typed builder and local validator for the static DAG shape accepted by the Helix v1
workflow API. Step types are sourced from `@helix/contracts` and the validator mirrors the
control-plane publish checks.

```ts
import { WorkflowDagBuilder } from '@helix/workflow-sdk';

const draftGraph = new WorkflowDagBuilder()
  .job('prepare-copy')
  .job('prepare-image')
  .join('assets-ready')
  .approval('editor-approval')
  .completion('published')
  .dependsOn('assets-ready', 'prepare-copy', 'prepare-image')
  .connect('assets-ready', 'editor-approval')
  .connect('editor-approval', 'published')
  .build();

// Pass draftGraph to @helix/producer-sdk:
// helix.workflows.create({ slug, name, draftGraph });
```

Available builder methods are `job`, `waitForSignal`, `approval`, `timer`, `pause`,
`join`, and `completion`. `connect(from, to)` adds one dependency; `dependsOn(step,
...dependencies)` is convenient for fan-in joins. Timer steps require a `Date` or parseable
timestamp and are serialized with `wakeAt`.

`build()` throws `WorkflowGraphValidationError` before an invalid graph reaches the API.
The checks include malformed nodes/edges, unknown step types, duplicate node IDs, missing
references, invalid timers, joins with fewer than two inputs, and cycles.

Use the standalone helpers when accepting graph JSON from elsewhere:

```ts
import {
  WorkflowDagBuilder,
  assertValidWorkflowGraph,
  validateWorkflowGraph,
} from '@helix/workflow-sdk';

const result = validateWorkflowGraph(untrustedGraph);
if (!result.valid) console.error(result.issues);

assertValidWorkflowGraph(untrustedGraph);
const extended = WorkflowDagBuilder.from(untrustedGraph)
  .completion('done')
  .connect('last-step', 'done')
  .build();
```
