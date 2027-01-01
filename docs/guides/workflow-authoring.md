# Workflow authoring

Coding agents working from an ordinary request start with the
[workflow-authoring skill](../../.agents/skills/workflow-authoring/SKILL.md). It gives the shortest
order of work and links back here for the rules.

Start with the assigned brief, its README and the [codebase map](../reference/codebase-structure.md).
Activation order and operator acceptance are in
[Dashboard ready on the Mac](https://github.com/users/julianthant/projects/5).

Read [workflow-model](../reference/workflow-model.md),
[task-contract](../reference/task-contract.md), [write-safety](../reference/write-safety.md) and
[guards-and-tests](../reference/guards-and-tests.md) for their contracts.

## 1 · What you author and what is derived

Author one browser-safe `src/workflows/<id>/workflow.ts`. It declares identity, input, presentation,
role, scenario IDs, step composition and the terminal result through `defineWorkflow`.
Workflow-owned task implementations live in `tasks/` with `task-registry.ts`; only backend
composition loads them. A step definition lives at
`src/workflows/<composition>/steps/<step>/step.ts`; the kit derives its chunk harness.

Organize workflow-owned tasks under `tasks/` and step definitions under `steps/`. Steps group tasks for the run timeline. Reused system operations stay in their system
store, and a thin workflow-owned task retains their typed result through declared dependencies.
Declare steps in prerequisite order. Put a step that supplies a result before each step that
reads it, including reads by parallel leaves. Reference checks and their reviews appear within
the owning step at their compiled execution positions. Keep Start selections and omission
contracts on their declared groups.

`src/workflow-kit/workflow-definition.ts` owns `defineWorkflow` (validation), `compileWorkflow`
(descriptor, graph, timeline, contracts, namespaces, display and manifest fingerprint), and
`composeWorkflowModule` (exact implementation bindings).

Do not author descriptors, flows, module files, node fragments or a second Explorer graph beside
`workflow.ts`. Do not add workflow-id branches to generic dashboard or runtime code. Extend a
shared capability at its owner when the requested behavior needs one.

`workflow-layout` constrains paths; `no-workflow-id-branches` refuses workflow-id literals in generic
code outside its reasoned `ALLOWED_SITES` list. Keep receipts and
evidence in the brief's main-checkout `.work/` evidence folder.

## 2 · Find, reuse or build

Search the task catalog in [stores](../reference/stores.md) by system, capability, effect, input
and output. `src/backend/app/registries/task-registry.ts` composes that inventory; update the
catalog entry when you add or change a store task.

| Need | Change |
| --- | --- |
| Existing operation with the same contract | Add a typed call to that exact contract in the workflow’s `tasks/` folder and group it in its timeline step. |
| Existing typed option | Bind the option from the workflow input. |
| New variant of the same browser operation and output meaning | Extend the shared contract and implementation with the typed option; update its consumers and tests. |
| Pure workflow-specific calculation | Use or add a task in `workflow:<id>`. |
| New page operation or output meaning | Add the contract and driver operation to the owning system store. |
| External write | Declare a `transaction` with prepare/commit contracts and their write-safety policy. |
| New generic dashboard interaction | Change the shared capability under its own approved scope. |

Reuse follows the operation and output contract. Bind or fold the useful facts from a page-read
task instead of adding another scrape for one field. A thin workflow-owned system-task call in a step module uses `reuseTask(step, identity, bindInput)` from
`workflow-definition.ts`. It returns the typed `identity` and `bind` used by `author.task`. The
identity retains the exact driver contract, including its input/output schemas and provenance; the system store keeps the driver implementation, session policy, screenshots and provenance. Such calls are fingerprinted through the workflow source closure, not registered again as mini-store implementations. Pure calculation tasks use `defineTask` and the workflow mini-store.

## 3 · Files and registration

Keep definitions browser-safe: use shared models, rules and workflow-kit factories. Do not import
backend task implementations, browser drivers, Playwright or credential access into a definition.
`src/workflow-kit/validation/source-layout.ts` derives source paths from role.

Under `src/workflows/`, write module names as bare quoted strings in imports and re-exports.
Use `import("./read-input.js")` for a dynamic import or `import("./read-input.js").Input` for a type.
The layout guard reports the file and line for templates, variables, parentheses and type assertions.

A step can split work into private kebab-case `.ts` files beside `steps/<step>/step.ts`, such as
`read-input.ts`. Import each helper from `step.ts` directly or through another helper in that folder.
Only files in the same step folder may import or re-export a helper. Other steps and `workflow.ts`
import the step through `step.ts`. Each helper follows the same browser-safe import rules and
300-line Workflows limit as `step.ts`.

Outside `src/workflows/`, use a bare quoted string for dynamic imports and inline import types
that mention `workflows/` or a private helper name. The layout guard rejects those mentions in
non-literal arguments even in a type annotation or an unreachable branch.

For a new operator workflow:

1. Create `src/workflows/<id>/workflow.ts` with one `defineWorkflow` call, workflow-owned `tasks/`
   and `task-registry.ts`, and step definitions under `steps/<step>/step.ts`. Each step owns its group metadata,
   typed wiring functions, result contribution and proof recipe through one `defineStep` call.
   `workflow.ts` calls those functions and concatenates their returned tuples. Keep task, gate,
   transaction, delegation and omission wiring in the step module. A module may own related groups
   when their dependencies interleave, as Separations identity and Job Summary do.
2. Create `index.ts` in that folder. Import the real workflow and step definitions, then
   export `registration = deepFreeze({ ... } as const)` using `deepFreeze` from
   `src/rules/validation/immutability.ts`. Follow Person Lookup or Separations:

   ```ts
   export const registration = deepFreeze({
     definition: exampleWorkflow,
     loadStore: async () => (await import("./task-registry.js")).exampleStore,
     proofs: [defineStepProof(exampleWorkflow, exampleReadDefinition)],
   } as const);
   ```

   Import the workflow from `./workflow.js` and each step definition from
   `./steps/<step>/step.js`. Declare the dynamic `./task-registry.js` import in `loadStore` so the
   worker can admit the workflow’s descriptor without loading its store. Import `defineStepProof`
   from workflow-kit and list every retained step definition exactly once.
   The step owns its proof `id`, `order` and `build` recipe. `defineStepProof` supplies the harness
   role and validates the built graph. Use `inheritStepProof(parent)` to share ingress and
   presentation; retain a specialized proof schema through `StepProofSpec<Input, Result>` when
   the proof takes different inputs. Reference typed build results directly, never search the
   parent graph by group key or entry id. Declare proof result dependencies in the step module.
   Add `records` when Records should name the person, as in [Records declaration](#records-declaration).
3. In `src/workflows/registry.ts`, put operator-started registrations in `PUBLIC_WORKFLOWS` in Run picker order.
   Use `ASSISTANT_ONLY_WORKFLOWS` with `surfaces.inputRun.assistantOnly: true` for Assistant-only entries.
   Put delegated workflows in `CHILD_ONLY_WORKFLOWS` in `src/workflows/child-registry.ts`. `src/backend/app/registries/workflow-registry.ts` composes each entry
   against the task-store inventory; a store or contract that does not bind fails at startup.
4. Add the workflow's failure codes to `src/models/failures/error-catalog.ts`.
5. Record copied source provenance, acceptance evidence and unfinished checks in the brief's
   evidence folder.

### Records declaration

`records` in `index.ts` is an optional `WorkflowRecordsDeclaration` from
`src/workflow-kit/records-declaration.ts`. Dashboard composition passes `WORKFLOW_RECORDS` from
`workflow-descriptors.ts` to the shared Records queries. The contract fingerprint comes from the
workflow definition. A standalone run without `records` appears with its day and outcome and no
person. A delegated child is left out unless it has a declared `members` edge or an
operation-member relationship.

```ts
const records: WorkflowRecordsDeclaration = {
  subject: (_run, _result, checkpoint) => {
    const plan = checkpoint("example-plan", ExamplePlanSchema);
    if (plan.state === "older-format") return { unavailableReason: "older-evidence-format" };
    return plan.state === "available"
      ? { eid: plan.value.emplId, name: plan.value.name, job: { kind: "position-number", number: plan.value.position } }
      : {};
  },
  members: [{ workflow: "example-member", edge: "example-people" }],
};
```

- `subject` reads the stored input, result or a named checkpoint. Records never calls it for a
  protected subject. Establish identity through a verified lookup. A typed or corrected Employee
  ID, including one supplied when a step is switched off, requires independent lookup evidence.
  The fourth argument checks retained lookup evidence for a related record or filing.
- `document` accepts only `Emergency Contact · page N` on the Records wire.
  A workflow that needs a different label requires a wire change.
- `members` names the child runs that stand for a batch. Set `group` when they belong under another workflow's worksheet.
- `upload` names the commit task and system that prove an upload. Set `ownsSystem` when no other write to that system is valid.
- `lookupIdentityVerified` declares which omitted identity steps prevent an OCR lookup from proving a person.
- `reviewRecords` serves OCR review records through the OCR record service. The member's `representedRecord`
  names the review record its run replaces.

Harnesses derived from the step definitions in `index.ts` enter `STEP_PROOF_MODULES`.
They do not enter the operator tuple or picker.
A group without a harness needs no step folder.

List delegated-only workflows in `CHILD_ONLY_WORKFLOWS` in `src/workflows/child-registry.ts`, outside
`PUBLIC_WORKFLOWS`. Give them no start surface.
The registry resolves a child only for a parent that declares its delegation edge. A child may
remain registered without a parent; I-9 Lookup uses this shape.

Registration refuses missing or duplicate stores and a store that binds a different contract
object. Import the real contract value; an equivalent schema or copied declaration does not satisfy
`composeWorkflowModule`. `auditImplBindings` in the workflow registry checks
`src/backend/app/registries/pending-impl-bindings.json` against contracts used by registered
workflows. Remove a pending entry when its implementation exists. Pending records do not make tasks executable.

## 4 · Write `defineWorkflow`

### 4.1 Definition fields

Use the current `WorkflowDefinitionSpec` in `src/workflow-kit/workflow-definition.ts`. It combines
`WorkflowDescriptorSpec` presentation fields with `input`, `role`, optional `intake` and `steps`. Explorer is generated from the registered definition: give each
timeline group a `description` and `operatorFields` with fictional examples, and declare
`nodePurposes` only for nodes in groups without a description. The compiler supplies `flow`, `timeline`, and `contractFingerprint`.

- Apply defaults in the ingress `input` schema. Use `defineCanonicalInput` from
  `src/models/workflow/canonical-input.ts` for the complete stored input without defaults.
  `dryRun` belongs to the run envelope, not the workflow input.
- Use `defineWorkflowRole` from `src/workflow-kit/validation/module-role.ts` for `standalone`,
  `composition` or `chunk-harness`. A harness names its composition and timeline step.
- Use shared models for parsing, details, identity, presentation and capabilities; examples must
  parse. Scenario IDs are contract metadata, not execution evidence.
- Explorer displays optional `intake` projection metadata. Use `defineIntakeProjection` with the
  canonical schema objects from `src/models/fields/registry.ts`. A projection does not enable
  a start option. Declare saved row inputs through the workflow's start surface.

Choose up to three [Queue facts](../reference/workflow-model.md) in `details`. Add
`queue: { order: 1 }` to the first answer an operator needs, then use 2 and 3. Reuse the field's
label. Leave `queue` off names, internal codes, failure messages and values that repeat the status
or outcome badge. Leave it off a batch with no shared result.

A fact comes from a finished task. When the detail reads the terminal result, list the task fields
that prove it in `from`, final answer first. The first listed step that returned the field decides,
and an explicit null leaves the fact out. For an employee ID, use `label: "EID"` and
`display: "eid"`, and list only a unique match or a verified read. Never list a value that only repeats what
the operator typed; add `provenWhen` when the same field can hold either. For a list of confirmed people, add `only` to read the one entry. Use `words` to turn a stored code
into operator text; a code without words is left out. Set `groupable: true` when many people share
the value, such as a department. Never group by an employee ID, a name or a date.

### 4.2 Entries and binds

`steps` receives a `WorkflowAuthor` and composes step-module build results. Return `{ steps, result }`, where `steps` is an ordered array
of `[group, entries[]]`. List steps and their entries in execution order. References name the upstream values a bind can read.
The compiler refuses a reference to a later step or substep.

| Author method | Declaration |
| --- | --- |
| `task(identity, references, bind)` | Read contract, stable `id`, `replay`, optional label and `when`. |
| `gate(identity, references)` | Stable `id`, label, result schema, optional `statusKey` and `when`. |
| `transaction(identity, references, { prepareBind, commitBind })` | Prepare/commit contracts, dry-run and probe policy, positive integer probe-to-fence budget, optional retry policy. |
| `branch({ id, cases }, references, choose)` | Select one named case through the existing graph branch; each case lists nonempty downstream targets. Unselected targets are skipped, including transactions. Branch selections are control flow, not terminal evidence. |
| `parallel(identity, branches)` | Explicit branches with task or delegate leaves; see §8. |
| `delegate(identity, references, { bind, deriveChildItemId })` | Typed child-run target and policy; see §8. |
| `result(schema, references, derive)` | Terminal result schema, references and pure derivation. |
| `group(step, { manual, locked, description, system, operatorFields, review })` | Manual values and locking policy (see §7), plus description, system, operator fields, and Explorer review (see §4.4). |

Binds receive `input`, referenced `outputs`, optional `protectedInputBindings` and optional `dryRun`.
Declare all dependencies. For required nullable facts, use `requireFact(value, nodeId, path)` from
`src/workflow-kit/workflow.ts`; handle valid absent/conditional arms explicitly.

Choose `replay: "checkpoint"` for durable values. Choose `"always-rerun"` for browser state that
must be recreated or a check that must run again. This choice controls checkpoint reuse, not whether
the runtime records the output.

`when` declares `is-true`, `is-false`, `is-present`, `is-absent`, `equals` or `not-equals` over
input/node paths through `src/models/workflow/node-condition.ts`. Node operands require dependencies;
skipped outputs are `undefined`.

### 4.3 Refusals and compiler identity

`defineWorkflow` validates on import: groups and entries are nonempty, keys/labels/IDs are unique,
each entry has one owner, references resolve once, and dependencies have no cycle. Step-owned
entries use the exact shared step object. Omission refusals follow §7.

`compileWorkflow` requires a factory-produced definition and memoizes by definition object. Its
contract fingerprint covers the kit version, id, version, declared schemas, entry graph, task
contracts, and the execution sequence when it differs from dependency order, never source bytes.
A code-only change to a read task, including one whose freshness is
infinite, reuses older checkpoints until you bump the workflow `version` (or `WORKFLOW_KIT_VERSION`
for a kit semantics change); bump it whenever task semantics change without a schema change. Writes
always refuse across app builds. `composeWorkflowModule` refuses missing/duplicate stores and mismatched
contract objects. Fix the named owner rather than copying a declaration.

### 4.4 Explorer

`workflowExplorerDeclaration` projects the definition; the backend checks graph and timeline
coverage. Keep stable entry/leaf IDs and exact contracts. Branch choices are hypothetical.

Each owning group declares `review` through
[`WorkflowStepReview`](../../src/models/workflow/review-spec.ts): ordered pages, action/check/read
lines and fields. A field references a visible `operatorField` by label, or declares its own
`label` with `transactionFields` pointing to the owning transaction's prepare input or output
paths. Fixed workflow choices use `constant` with the owning transaction `nodeIds` and value.
Compilation checks each transaction path against its prepare contract; the backend derives its
finite options from that contract or the field's display mapping. These review declarations do
not add transaction sources to Logs operator fields. Use real page names and the modes
`Fill form` or `Read only`; local or gate-only steps can have no pages. Source drawer prose belongs
beside the field reference. A source `read` names an exact step key, page title and field label;
its ordered `chain` can refer to earlier reads in the same workflow. Every declared branch case
needs a label when the group supplies review metadata. Compilation rejects unknown, ambiguous or
out-of-step references.

Source paths may name structured values such as a Kuali field's present/absent object. Those
references remain intact; automatic dropdown options require a complete finite scalar vocabulary
for every source of the field.

The backend derives `reviewSpec` from these groups, existing run surfaces, omission forms, task
session declarations, graph policies and declared failure codes. Control kinds and options use only
the input alternatives admitted by each control's declared modes. Register each normalized failure
sentence in the error catalog. Session requirements describe preparation and use, never observed
sign-ins or acquired locks. Explorer serves child-only definitions for inspection without adding
them to the Run picker. For a preview-only workflow with one live input mode, Explorer uses
the launch policy to stop the other live modes before opening sessions or drawing the timeline.
The dry-run walkthrough and its simulated decisions remain available.

Use `review.transactionHolds` when a transaction permits dry-run preparation and its live
prepare always stops with a declared failure. Explorer shows that failure as the live outcome
and omits Save and reuse choices for the held transaction. The launch and execution policies
remain with the workflow and task contracts.

## 5 · Person Lookup: reuse and a pure fold

`src/workflows/person-lookup/workflow.ts` declares `searching`, `cross-verify`, `active-status`,
conditional `crm-dates` and the optional `reference-check`, without gates or transactions. `crossVerify` references `searching` and
requires `selection.selected`; the result handles included dates and `not-requested`. Read this
complete definition for schemas, parser, intake and presentation. Its five retained read-only
harnesses live under `steps/` and import its shared step/node identities. Each includes the upstream
read groups needed by its target step and reuses the exact input, canonical schema and input defaults.

## 6 · Separations: shared steps, gates and transactions

Read `src/workflows/separations/workflow.ts` for the composition. It builds Kuali extraction, identity and Job Summary, timecard, identity review, pending-termination cleanup, UCPath termination, and Kuali finalization. Job Summary is wired in the identity-check step module. The six proofs in `src/workflows/separations/index.ts` include Reference check.

### 6.1 Shared step identities

Use `defineWorkflowStep` from `src/workflow-kit/workflow.ts` and `defineStepEntries` from
`src/workflow-kit/workflow-definition.ts` when a composition and harness share identities.
`defineStepEntries(step)` provides `task`, `transaction` and `operatorGate` identity factories.
Identities carry the exact frozen step object and policy. Wiring remains in the author's methods.
Each harness imports those identities from the composition and binds its own ingress.

### 6.2 Conditional operator gate

Separations' `identityApprovalGate` conditions on `packet.emplIdSource`. The gate references the
comparison; the approval fold references comparison and gate and handles the skipped `undefined`
arm. The shared runtime owns parking and `resolve-gate`; workflows do not resolve their own gates.

### 6.3 Transaction identity and binds

A transaction declares `prepare`, `commit`, `dryRun: "stop-after-prepare" | "unsupported"`,
`probePolicy: "always" | "retries-and-recovery-only"`, `probeToFenceMaxMs` and optional
`retryBeforeFence` and `onAbsence: "stay-parked"`. The task contracts own probe, verification, target and saved-effect policy;
read [write-safety](../reference/write-safety.md) before changing them.

Bind prepare and commit from canonical input and referenced facts. `commitBind` does not read the
prepare task's output: its target is available before page mutation. Downstream output is a
`TypedTransactionOutcome`, not the bare commit output. For example, Separations reads
`outputs[TERMINATION_NODE].output.receipt` and checks the outcome's `disposition`.

Use the shared write runtime rather than adding workflow-specific fences, receipt writers or retry
logic. Repeat a completed transaction only through an admitted source-bound Rerun plan with the
required repeat-warning acknowledgment and exact server-owned repeat authorization. Follow
[write-safety](../reference/write-safety.md#explicit-repetition) for fresh occurrence proof; never
retry an UNKNOWN submit through generic retry.

## 7 · Omissions

Declare `StepManualDeclaration` from `src/models/workflow/step-omission.ts` beside the step identities. Pass it as `manual` to `group(step, { manual })`.

- `form.fields` uses the closed vocabulary: `text`, `us-date`, `eid`, `integer`, `boolean`,
  `enum`, `iso-date`, and `text-list`. Fields are required unless marked optional.
- `produces` maps that step's task entry IDs to pure functions of `{ facts, scope, assertedAt }`.
  Each function returns the task's complete schema-valid output.
- The manual declaration can replace task output through `produces` or skip nodes through `skips`. Gates and transactions require explicit `skipsGatesAndTransactions` authority. Nodes with neither a replacement nor a skip still run.
- The compiler refuses producers for another step or for a non-task entry. It also refuses an
  outside entry that reads an omitted member not rebuilt by `produces`.
- Place a mandatory verifier outside the omittable step. Rebuild needed facts from the form, move
  the reader inside the step, or declare the check separately.

Result schemas and derives handle omitted entries: Separations uses `omittedOr` and
`{ state: "omitted", step }`. Assertion checkpoints cannot replay as observations. Admission and
execution validate facts and rebuilt outputs through the omission and task schemas.

## 8 · Parallel and delegate entries

See `tests/support/fixtures/workflow-definition-fixtures.ts` and
`tests/workflow-kit/workflow-definition.integration.test.ts` for executable compiler/runtime
fixtures. OCR declares page delegates and Onboarding declares its I-9 delegate.

A parallel identity declares `join: "all"` and `failure: "fail-fast"`. It needs at least two
branches, each with a unique ID and nonempty task or delegate leaves. A leaf belongs only to its
parallel entry, not another branch or timeline tuple. Task leaves checkpoint independently. Readers
reference leaf values directly; the parallel output names the branch-to-leaf mapping. Parallel `"all-settled"` is
a named `capability-unavailable` refusal.

A delegate declares `target: { id, input, result }`, `edgeId`, `cardinality`, `await`, `join`,
`DelegationPolicy`, a child-input bind and `deriveChildItemId`. Admitted shapes are
`one/terminal/one`, `many/terminal/all`, `many/terminal/all-settled`, or either cardinality with
`none/none`. It returns `DelegationManifestRef` without a wait or typed child outcomes after terminal
waits. It uses child-run authority.

Set `capabilities.delegationDisplay` for the workflow's default visibility. Omit an edge's
`policy.visibility` to inherit it; an explicit edge choice wins. With neither setting, it is `inline`.

Put independent delegates in the same parallel step when every fan-out must be admitted together.
The runtime commits all of them before one claim release and waits for their awaited outcomes
before advancing to the next operation. Reference comparisons sourced by a parallel leaf run
after the whole operation so a review gate cannot split the cohort.
Give each delegate its own target schemas, edge, policy and cardinality. A form needing only one
lookup declares only that delegate. Keep a dependency on another leaf's result sequential; delegate
cohorts refuse sibling-result dependencies. External task, gate or child prerequisites execute
before the cohort. Replay, cancellation, retries and UNKNOWN-write fences remain per delegate.

Choose `resume-parent` when a completed child retry may join automatically. Choose
`manual-parent-resume` when the operator must release the parent with its existing Paused/Resume
control after the retry settles. That acknowledgement binds the exact child attempt and result;
another retry requires another Resume. `block-parent` holds the same parent row and propagates its
block through waiting ancestors. Approval gates remain visible only on their owning run.

For record-based reads, declare `sourceRecordIds(scope)` as nonempty unique record sets aligned
with the bound children. Rebuild pure review tasks with `replay: "always-rerun"` when child retries
can change their records. The runtime authenticates revised membership and checkpoint rebinding;
it reuses a read only when its input, record association, schemas, configuration and freshness match.
Approval snapshots remain immutable, and refresh never replays a successful transaction.

During a parent dry run, a delegated child with no transactions keeps the dry-run flag and returns
its normal typed read-only observations. Registered descendants that support preparation make a
parent eligible for preview even when the parent has no local transaction. Awaited child previews
aggregate as preview evidence; they cannot feed ordinary typed bindings or the authored terminal
derive. Dependent stages remain unavailable. Dispatch without waiting records partial coverage.
A child with an unsupported transaction refuses admission. Standalone read-only workflows still
have no transaction-preview option. Declare the real child and transaction graph; support is derived.

## 9 · Add a task only when needed

Follow Person Lookup's `ReadActiveStatus` fold:

- Contract: `src/models/workflows/person-lookup/read-active-status.ts`.
- Sessionless implementation: `src/workflows/person-lookup/tasks/read-active-status.ts`.
- Store: `src/workflows/person-lookup/task-registry.ts`, loaded by the backend task registry.
- Bind: `src/workflows/person-lookup/workflow.ts`.
- Tests: `tests/workflows/person-lookup/tasks/read-active-status.test.ts`.

Record every output leaf with `ctx.recordData`; use `ctx.fail` with a declared error code for a
refusal. A direct implementation test with a no-op recorder cannot prove executor provenance.
When adding an output leaf, update its recording and use the real provenance collector in proof.
Pure derived tasks cannot refresh upstream captures; `ReadActiveStatus` explicitly has infinite
own freshness and ages its inputs through the shared dependency policy.

A browser task uses `defineTask(driver, contract, implementation)` with the exact
`DriverDeclaration`. Read the system's `AGENTS.md`; selectors and page interpretation belong in
its driver and UI registry. Verify within the assigned scope. Regenerate the catalog and manifest
when their inputs change.

## 10 · Verify the change

Select focused tests for the changed behavior. Use CI for tests, lint, and typecheck. Check affected generated output. Tests mirror source under `tests/`, dropping `src/`; integration files use
`.integration.test.ts`. Shared fixtures and helpers live under `tests/support/`.

Inspect these existing tests for the affected seam:

- `tests/workflow-kit/workflow-definition.test.ts` and
  `tests/workflow-kit/workflow-definition.integration.test.ts`: compiler and runtime.
- `tests/workflows/registry.test.ts`: registration identity and ordering.
- `tests/architecture/workflow-kit/workflow-layout.test.ts`: paths.
- `tests/architecture/workflow-kit/no-workflow-id-branches.test.ts`: no workflow-id branches in generic code.
- `tests/architecture/workflow-kit/descriptor-coverage.test.ts`: descriptor and bundle-boundary coverage.
- `tests/architecture/workflow-kit/step-omission-invariants.test.ts`: omissions.

Check `auditImplBindings`
consumers when their inputs change.

Follow the assigned brief and [test schedule](../../AGENTS.md#testing-instructions). Preserve assertions, membership, isolation, coverage floors, and timeouts.

Use the signed-in dashboard Run surface for workflow execution. Select Dry Run only where the
registered workflow graph supports local or delegated preparation; graphs containing only reads use their ordinary mode.
Rehearsal declarations and test-target availability validate verification inputs, not authentication
or permission to execute. Missing manifests and unavailable subjects remain explicit refusals;
do not substitute a fixture or another subject.

## 11 · Debug at the owner

- Definition errors occur on import. Inspect the named group, entry or reference, then run the
  focused importing test and typecheck. Reordering tuples does not change dependencies.
- `workflow bind requires <node>.<path>, which is null|absent` comes from `requireFact`. Model the
  valid upstream arm or refuse explicitly; do not supply a plausible default.
- [Select the CLI profile](running-locally.md#cli-profile) before inspecting a copy.
- Task failures use their declared `errorCodes`; `npm run cli -- explain run <traceId|runId>` reads run evidence.
- `npm run cli -- storage doctor` inspects storage health. In a staging, development or branch
  checkout, `npm run dashboard` starts the local dashboard. Diagnostics do not prove a transaction
  completed.
- Use the dashboard Assistant for operator run questions. Selector and page-state failures belong
  to the system driver. Use the repository's playwright-cli procedure within the authorized scope
  and snapshot before choosing locators.

Keep actual commands, results and unrun obligations in the brief's evidence. Do not treat a fixture
pass, an old live receipt or a declared scenario as current external-state proof.

## 12 · What file to change

| Change | Owner |
| --- | --- |
| Groups, options, manual forms or binds | The owning `step.ts` and its composition in `workflow.ts` |
| Shared harness identities | Composition `workflow.ts` and affected `step.ts` binds |
| Selectors or page interpretation | System driver/UI registry |
| Operation input/output/effect | Task contract, implementation and consumers |
| Authentication | Session provider/login declaration |
| Retry/checkpoints | Executor/recovery services |
| Logs, receipts or dashboard projection | Shared runtime/projection owner |
| New workflow/store | Registration files in §3 |

Grouping/options changes need no new implementation file. Update affected tests and derived
products. Do not add per-workflow adapters, checkpoint writers, screenshot hooks or bootstraps.

## 13 · Start from an ordinary request

Use the checklist to translate the operator’s request into a workflow. Apply the rows relevant to
the requested behavior. The linked pages own the contracts.

| Behavior | What to decide and declare |
| --- | --- |
| Step order | Dependencies set execution order and tuples set display order (§4.2). Resolve identity, read facts, fold them, ask for approval, then write or publish. |
| Skipping | Use `when` for a condition in the data and `manual` for a step the operator may switch off (§7). A skipped output is `undefined`, so the result schema needs an arm for it. |
| Failure | A task failure ends its run. Return an expected business outcome, such as no match, as data. A batch puts each person in a child joined with `all-settled`, so one failure keeps the other results. |
| Lookup | Carry zero, one and several matches as separate states. Compare the person the page displays with the person requested. |
| Stale facts | When resolving a gate, Relay refuses expired evidence from its direct `checkpoint` dependencies with finite freshness limits, including in read-only runs. Separately, Relay checks replayed facts that can reach a scheduled transaction. Stale checkpoint facts refuse replay unless an allowed audited override applies. Stale `always-rerun` reads run again. Derived facts age from the original observation. Show when report facts were read. [Freshness](../reference/workflow-model.md#55-freshness-and-provenance). |
| Recovery | Retry, Resume and Rerun follow from `replay` and the delegation policy, subject to the graph's recovery eligibility. Decide how to recover a published partial report (§14). An unproved write parks as UNKNOWN and leaves only through [parked-write resolution](../reference/write-safety.md#41-parked-write-resolution). |
| Preview | A transaction declares `stop-after-prepare`. A task that saves a workbook declares `dryRun: "stop-before-publish"`. A standalone graph with only reads offers no dry run. |
| Approval | Add a gate when a person must choose or authorize. The gate shows the evidence it binds, and a later task checks the answer against that evidence. |
| Write identity | One natural key per external effect, with a probe and an independent saved-effect verifier. Two different effects never share a key. [Write safety](../reference/write-safety.md#write-contracts). |
| Reference rows | `referenceCheck` compares mapped scalar fields for one resolved key. A batch parent declares `workbookCheck` to capture optional picks and delegates one child per person to a workflow declaring a matching `referenceCheck`. The runtime inherits picks by matching check ID, except for Person Lookup children. Each receiving child compares its own fields. Only the OnBase filing child reuses an applicable parent's accepted review. |
| Timeline | `rows` groups steps, including a child's steps, under one label. Once a row names a child workflow, the rows must show every node of that child exactly once. |
| Records | The Records dialog reviews OCR records. Other workflows show their results through `details`, `operatorFields` and output workbooks. |
| Exports | Save results through `workbooks/read-result` into the [Spreadsheets library](../decisions/spreadsheets-workflow-output.md); the operator downloads from there. Document ZIPs use `artifactProjections`. |
| Privacy | Classify every new output leaf in `src/models/trust/evidence-classification.ts` or its workflow file. An unclassified leaf refuses. |
| Assistant | It lists workflows whose source is `served` or `assistant-only`, using facts generated from the definition. Use the dashboard for workflows with required workbooks. Emergency Contact also supports a PDF start proposal with a saved roster (§15). |
| Tests | Cover each arm above with fictional data (§10). |

Reference limits shape spreadsheet requests:

- The library captures all data rows of a selected worksheet at its selected revision in
  `src/backend/workbooks/reference-capture.ts`. Both OCR and Emergency Contact declare
  `workbookReference.mode: "all"`. The roster input binding in
  `src/backend/runs/workbook-input.ts` captures roster evidence for matching PDF records, and
  `chooseOcrRoster` applies retained row choices. The document supplies the subjects.
- Generic `workbooks/read-reference` is keyed. The retained reader in
  `src/backend/workbooks/carried-run-references.ts` refuses an all-mode reference.
  Use `mode: "keys"` and `referenceKeys` for the roster example. A generic workbook-driven run
  that takes every selected row as a subject still needs implementation.
- A new workflow gets the worksheet row picker from its own declarations:
  - Reuse `roster` and `rosterChoice` from `OcrCanonicalInputSchema.shape` in the canonical input.
    The input schema may default `rosterChoice` to `not-required`. Other fields are the workflow's own.
  - Set `workbookReference` to `ocr-roster` with `mode: "all"` and `keyFieldId: "eid"`. Set
    `requiredWorkbookFields` to `OCR_ROSTER_FIELDS`, which is exactly `eid` then `fullName`.
  - Add the `worksheet-row-choice` operator gate with result `WorksheetRowChoiceSchema`, waiting when
    input `rosterChoice` equals `required`. A run whose rows agree skips the gate.
  - Register the gate in `src/models/trust/gate-decision-entries.ts` with `rowSelection: "roster"`,
    and register each step proof that contains it.
  Registration refuses an unusable pairing and names the missing or extra field. The
  [row selection table](../reference/data-intake-and-edit-data.md) lists what each selection needs.

### Visibility

`src/workflows/registry.ts` decides who may start a workflow, and
[`dashboard-workflow-sources.json`](../../config/dashboard-workflow-sources.json) decides whether it is
offered. Dashboard startup requires `surfaces.inputRun.assistantOnly: true` for source
`assistant-only` and refuses that flag for source `served`. Check in UCPath uses the flag for read
sessions. The generic proposal tool refuses Assistant-only descriptors. Keep a workflow `hidden`
until its wiring and acceptance are complete, and keep an existing workflow's visibility unless
the ticket changes it.
[Source policy](../reference/frontend-backend-integration.md#static-workflow-source-policy).

After a definition, its label or its visibility changes, regenerate the Assistant facts with
`scripts/build/generate-assistant-knowledge.ts`. The Assistant refuses stale facts. A label that
shares words with another workflow can make the Assistant ask which one was meant. Check
`src/backend/assistant/workflow-selection.ts`.

## 14 · Example: job status roster

This example is a proposed design. No `job-status` workflow is registered.

> Here's my student roster. Can you check everyone's job status in UCPath and give me a spreadsheet?

**Decide the result.** Employee ID identifies the person. Recommend one row per job, since a
person can have jobs with different statuses. If the operator needs one row per person, agree on
a rule for mixed statuses. The request authorizes reads and a new workbook.

**Prepare the subjects.** Resolve missing IDs with Person Lookup where possible and submit each
confirmed ID once. Keep the original worksheet and row numbers for manual reconciliation.
The keyed workbook reader needs the submitted IDs. Taking every roster row as a run subject
is a missing capability.

**Reuse the contracts.**

| Need | Registered owner |
| --- | --- |
| List of IDs | Whole-text parser pattern in CRM Document Download |
| Roster evidence | `workbookReference` in `keys` mode, `referenceKeys` and `workbooks/read-reference`, with Employee ID and Full Name mapped |
| Jobs for one person | `ucpath/read-job-summary` |
| Report publication | `workbooks/read-result` |

Declare a parent and a child using §3. Bind one ID and an explicit `asOf` date to each child.
Delegate with `await: "terminal"`, `join: "all-settled"` and `onChildFailed: "allow-partial"`.
Fold the settled child outcomes into one table and publish with `dryRun: "stop-before-publish"`.
Keep the parent hidden until acceptance and register the child as child-only. Use Run for the required
roster selection.

The [Job Summary reader](../../src/backend/systems/ucpath/driver/workforce-job-summary-operation.ts)
returns job details per employee record. Its `asOf` date selects effective-dated details.
Payroll Status comes from the search grid at read time and may be absent. Historic status
requires date-specific proof. Report it as Unknown when that proof is unavailable.

**Define the table.** Account for every submitted ID with one or more rows.

| Outcome | Report |
| --- | --- |
| One or more jobs | One row per employee record, with observed status, record number, department, title and effective date |
| Status absent | Not shown |
| Historic status unproved | Unknown, with any observed grid status separately labeled |
| Failed or cancelled child | Not read |
| Missing roster row | Not in roster, alongside the UCPath result |
| Several roster rows for the ID | Several roster rows, without choosing a name |
| Roster and UCPath names differ | Both names, marked for review |

Show when the facts were read and distinguish the requested detail date from the effective date.
A failed child supplies a failure ID without the failure code, so the automatic report keeps
`Not read`. During manual reconciliation, the operator opens the linked child in Logs and checks
the failure details to distinguish `employee-not-found` from other failures. Automatic workbook
classification would require typed failure evidence that the settled child outcome does not expose.

**Optional reference check.** Use `workbookCheck: EMPLOYEE_REFERENCE_CHECK` on the parent
and a matching `defineReferenceCheck` on the child to compare its own scalar ID and name.
For a name comparison, select a distinct comparison worksheet with Employee ID (`eid`)
and Full Name (`fullName`) mapped. Selecting the same worksheet revision for both roles
refuses Start. A distinct worksheet with only Employee ID mapped can pass Start, so check
the Full Name mapping explicitly. With no optional pick, the comparison is skipped.

Use the first two fictional employee IDs from the
[spreadsheet fixtures](../../tests/support/fixtures/dashboard/spreadsheets-story-fixtures.ts).
In the example roster, assign the first ID to Rowan Vale and the second to Taylor Reed.
A distinct comparison worksheet maps both fields but lists the first ID as Morgan Stone and
the second as Taylor Reed. If Job Summary returns Rowan Vale and Taylor Reed for their
respective IDs, Rowan Vale's child waits at its own review gate, while Taylor Reed's child
can finish.
Publication waits until the conflicting child's review is resolved and the child settles.
The operator can resolve the review with Continue anyway or Cancel run. A cancelled child
is accounted for as Not read. A completed child alone does not prove name agreement.

The generated reference gate depends directly on the workbook comparison, which has no age
limit. If the roster review must enforce Job Summary freshness, make the Job Summary read a
direct `checkpoint` dependency of an explicit gate. If that gate refuses expired evidence, cancel
the waiting run and start a fresh parent run to reread UCPath and compare the selected worksheet
again. The refused decision leaves the gate waiting.

**Publish and reconcile.** A dry run builds the table without saving it. An ordinary run
publishes one workbook with one worksheet. As a separate manual check, reconcile every
original roster row against the published result, link duplicate rows to the same ID's results,
and record why each unchecked row was excluded. Keep the manual reconciliation separate from
the published workbook. If rows remain unchecked, record that the report is incomplete in
the manual check.

**Recovery.** If a published report is incomplete, resolve the cause and start a new parent
run with reviewed inputs and worksheet selections. Reconcile that report against the full
roster again. Child Retry cannot repair the finished publication. The
[publisher](../../src/backend/workbooks/workflow-workbook-service.ts) refuses changed content
under the same run ID. A fresh run saves a new workbook. Retain the original.

**Tests.** Use fictional data to cover multiple jobs, missing status, unproved historic status,
failed children, missing or duplicate roster rows, and coverage of submitted IDs. Exercise
same-sheet refusal, the distinct-sheet name conflict and blocked publication described above,
dry run without publication, one published table and recovery through a fresh parent run.
Follow the [workflow checks](../reference/guards-and-tests.md#9-change-checklists) for
registration, proofs and scenarios. A live read is a separate operator decision.

## 15 · Example: approve a PDF, save and file

> Review these contact PDFs, update UCPath and file each approved page to OnBase.

**Decide the filing scope.** Reuse [Emergency Contact](../../src/workflows/emergency-contact/workflow.ts),
its [member](../../src/workflows/emergency-contact-member/workflow.ts) and
[OnBase](../../src/workflows/onbase/workflow.ts). Ask whether filing the first source page of
each approved record suffices. The current binding selects that page and suppresses repeated
filing candidates for the same employee and page in the batch. Filing every source page
needs a new capability.

**Whole-page privacy.** [Page extraction](../../src/backend/systems/onbase/tasks/read-source-page.ts)
copies the entire original page without redaction. Before releasing records in a filing-enabled
run, confirm that every part of each page to be filed belongs in the exact employee's file,
including content from excluded records. The current workflow has no automatic whole-page
privacy check. An employee match or a matching PDF digest cannot prove this association.

If a page contains another employee's records or its association is uncertain, choose
`Do not file` for the batch. If you discover this after starting with `File` and before record
release, cancel the original run and verify that it has reached Cancelled without releasing
the records. Start a replacement with `Do not file` only after verifying cancellation.

**Launch and approve.** Start Emergency Contact in Run or use its Assistant PDF proposal with a
compatible saved roster. Before attaching a PDF in Assistant, check that you can share the full,
unredacted PDF with the model. Assistant sends it as model input during the proposal conversation,
before you confirm the workflow start.

Map Employee ID and Full Name on the selected roster worksheets. Review the current PDF batch,
roster and filing choice. Confirmation starts the run. `Do not file` disables OnBase filing for
the batch. The Assistant sends the PDF during the proposal conversation with either filing choice.
Release the reviewed records in Logs only after the whole-page check when filing is enabled.

**Separate the two effects.** Apply §13 to each effect and keep its evidence independent.

| Action | Evidence required |
| --- | --- |
| Review PDF | Operator release of the exact source, included records and approved fields |
| Identify and plan | Match the displayed employee ID and name, read the complete saved contact set and plan the changes |
| UCPath Save | Probe and prepare the approved plan, then verify the complete persisted contact set with `ucpath/verify-emergency-contact-plan` |
| OnBase Import | After the contact transaction settles, verify the employee, document type, keywords and exact single-page upload, then use `onbase/verify-import` to confirm the saved effect |

Dry runs preview both effects without Save or Import. Each effect has its own write key,
probe and saved-effect verifier. See [write safety](../reference/write-safety.md#current-write-keys).
A click, success banner or operator approval cannot prove a persisted effect.

**Recovery.** If an attempted Save or Import cannot be confirmed, retain its UNKNOWN intent
and recheck through [parked-write resolution](../reference/write-safety.md#41-parked-write-resolution).
Never repeat an uncertain write. When filing fails after a proved Save, retain the Save proof.
Before using the eligible [filing recovery](../reference/dashboard-surfaces.md#emergency-contact-filing)
path for a pre-Import failure, apply the whole-page privacy check again for the exact employee
and source page. If the association is unsafe or uncertain, withhold filing recovery. If Import
has already been attempted and the page association is unsafe or uncertain, treat the filing as
uncertain, inspect its existing evidence read-only and do not repeat Import.

**Tests.** Cover approval, first-page selection, duplicate filing suppression, dry run and
independent effect verification with fictional PDFs and roster rows. For manual acceptance,
include a shared-page case where page 1 contains Employee A's and Employee B's records.
The page is unsafe to file even if B is excluded, because B's content remains on the copied page. Before release, cancel a filing-enabled run and verify cancellation
before starting with `Do not file`. Verify that the approved contact updates in the non-filing
run proceed without an OnBase delegate. Exercise the manual whole-page check before eligible
filing recovery and verify the no-repeat rule for an uncertain Import.

## Not built yet

These capabilities are absent from the current branch. The proposed Job Status workflows, their
roster output and historical-status verification are also unimplemented.

- Generic Records for workflows other than OCR review. Declare workflow-provided record facts as
  typed task outputs and results. Reuse them through existing display projections such as
  `details` and `operatorFields` and permitted Assistant evidence reads. Generated Assistant
  workflow facts describe the definition. Preserve identity, provenance, uncertainty and evidence
  classification when presenting run facts. Generic per-record display and Assistant support for
  arbitrary workflow records need implemented contracts before use.
- Generic Assistant starts and reruns that accept a required spreadsheet selection. Emergency
  Contact's PDF proposal uses its saved roster (§15).
- Assistant duplicate review for a batch of employee IDs (§14).
- A run that takes every row of a saved roster as its subjects.

## Activation

- Workflow wiring connects Run, Rerun, Queue, Logs, Explorer, applicable OCR/Records, notifications
  and Analytics through existing components; Explorer timelines come from registered definitions.
- The [static source policy](../../config/dashboard-workflow-sources.json) lists served entry points. Workflow activation requires the applicable live verification and operator sign-off.
