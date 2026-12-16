import { describe, it } from "vitest";
import { currentBuildId } from "../../../../src/backend/runtime/build-id.js";
import { timelineCheckpointReference } from "../../../../src/models/events/timeline.js";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { taskSpanPath } from "../../../../src/backend/logs/span-emitter.js";
import { deriveGateResultCheckpointFingerprint } from "../../../../src/backend/runs/commands/gate-command.js";
import { executeClaimedRun } from "../../../../src/backend/runtime/execution/run-executor.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../../src/models/workflow/presentation.js";
import type { StepManualDeclaration } from "../../../../src/models/workflow/step-omission.js";
import { NodeIdSchema, TraceIdSchema } from "../../../../src/rules/identity/ids.js";
import { flow } from "../../../../src/workflow-kit/flow.js";
import { defineWorkflowDescriptor, type AnyWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import { HASH_A, UUID_4 } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN, RUN_ID } from "../../../support/fixtures/phase1f-run-fixtures.js";
import {
  claim,
  createRunExecutorFixture,
  FixtureCanonicalInput,
  fixtureContract,
  FixtureInput,
  FixtureIo,
  FORM,
  queuedRunFor,
} from "../../../support/helpers/backend/run-executor-fixture.js";

const { harnessFor, fixtureDescriptor, projectingDescriptor, invocations, foldScopesAsserted } = createRunExecutorFixture();

const SIGNAL = new AbortController().signal;

const honestDescriptor = fixtureDescriptor({ id: "omission-honest", code: "oh" }, {
  form: FORM,
  produces: { read: ({ facts }) => ({ disposition: facts.value, providerState: facts.value }) },
  skips: [],
});
const lyingDescriptor = fixtureDescriptor({ id: "omission-lying", code: "ol" }, {
  form: FORM,
  produces: { read: () => ({ wrong: "shape" }) },
  skips: [],
});
const bareDescriptor = fixtureDescriptor({ id: "omission-bare", code: "ob" }, { form: FORM, produces: {}, skips: ["read"] });

function inputConditionedDescriptor(id: string, code: string, manual: StepManualDeclaration) {
  const conditionedFlow = flow(FixtureInput)
    .step("read", fixtureContract, { dependsOn: [], replay: "checkpoint", when: { kind: "equals", of: { from: "input", path: "name" }, value: "Sampleworker, Casefixture" }, bind: () => ({ disposition: "observed" }) })
    .step("other", fixtureContract, { dependsOn: [], replay: "checkpoint", when: { kind: "equals", of: { from: "input", path: "name" }, value: "Someone, Else" }, bind: () => ({ disposition: "other" }) })
    .step("fold", fixtureContract, { dependsOn: ["read"], replay: "checkpoint", bind: ({ outputs }) => {
      if (outputs.read === undefined) throw new Error("fold reads read, which did not run");
      return { disposition: outputs.read.providerState };
    } })
    .build({ schema: z.strictObject({ folded: z.string().min(1) }), dependsOn: ["read", "other", "fold"], derive: ({ outputs }) => ({ folded: outputs.fold.providerState }) });
  return defineWorkflowDescriptor({
    id, version: 1, contractFingerprint: HASH_A, code, label: "Input-conditioned omission fixture", icon: "Search", category: "operations",
    canonicalInput: FixtureCanonicalInput, inputSubject: "name", surface: { shape: "single" }, enqueue: "reject-active", actions: STANDARD_WORKFLOW_ACTIONS,
    surfaces: {}, details: [], identity: { matchKey: (input: z.output<typeof FixtureInput>) => `name:${input.name}` },
    presentation: { title: (input: z.output<typeof FixtureInput>) => input.name }, scenarios: [`${id}/happy`],
    timeline: [{ key: "reading", label: "Reading", nodes: ["read", "other"], manual }, { key: "folding", label: "Folding", nodes: ["fold"] }],
    flow: conditionedFlow,
  });
}
const produced: string[] = [];
const bothProducedDescriptor = inputConditionedDescriptor("omission-conditioned", "oc", {
  form: FORM,
  produces: {
    read: ({ facts }) => { produced.push("read"); return { disposition: facts.value, providerState: facts.value }; },
    other: ({ facts }) => { produced.push("other"); return { disposition: facts.value, providerState: facts.value }; },
  },
});
const otherOnlyDescriptor = inputConditionedDescriptor("omission-conditioned-other", "oo", {
  form: FORM,
  produces: { other: ({ facts }) => { produced.push("other"); return { disposition: facts.value, providerState: facts.value }; } },
});

const ApprovalSchema = z.strictObject({ approved: z.boolean() });
const gateOmissionFlow = flow(FixtureInput)
  .step("read", fixtureContract, { dependsOn: [], replay: "checkpoint", bind: () => ({ disposition: "observed" }) })
  .gate("approval", { dependsOn: ["read"], label: "Approval", resolvedBy: "operator", result: ApprovalSchema })
  .step("fold", fixtureContract, {
    dependsOn: ["read", "approval"],
    replay: "checkpoint",
    bind: ({ outputs }) => ({ disposition: outputs.read.providerState }),
  })
  .build({
    schema: z.strictObject({ folded: z.string().min(1) }),
    dependsOn: ["read", "fold"],
    derive: ({ outputs }) => ({ folded: outputs.fold.providerState }),
  });

const gateOmissionDescriptor = defineWorkflowDescriptor({
  id: "omission-gate-fixture",
  version: 1,
  contractFingerprint: HASH_A,
  code: "og",
  label: "Step omission gate fixture",
  icon: "Search",
  category: "operations",
  canonicalInput: FixtureCanonicalInput,
  inputSubject: "name",
  surface: { shape: "single" },
  enqueue: "reject-active",
  actions: STANDARD_WORKFLOW_ACTIONS,
  surfaces: {},
  details: [],
  identity: { matchKey: (input: z.output<typeof FixtureInput>) => `name:${input.name}` },
  presentation: { title: (input: z.output<typeof FixtureInput>) => input.name },
  scenarios: ["omission-gate-fixture/happy"],
  timeline: [
    {
      key: "reading",
      label: "Reading",
      nodes: ["read"],
      manual: { form: FORM, produces: { read: ({ facts }) => ({ disposition: facts.value, providerState: facts.value }) }, skips: [] },
    },
    { key: "approving", label: "Approving", nodes: ["approval"] },
    { key: "folding", label: "Folding", nodes: ["fold"] },
  ],
  flow: gateOmissionFlow,
});

function secondRunFor(descriptor: AnyWorkflowDescriptor, startAt?: string) {
  return {
    ...QUEUED_RUN,
    envelope: {
      ...QUEUED_RUN.envelope,
      runId: UUID_4,
      workflow: descriptor.id,
      traceId: TraceIdSchema.parse(`${descriptor.code}-170000-3333`),
      contractFingerprint: descriptor.contractFingerprint, buildId: currentBuildId(),
      resolvedInstance: {},
      attempt: 2,
      ...(startAt === undefined ? {} : { startAt }),
    },
    input: {
      raw: { name: "Sampleworker, Casefixture" },
      parsed: { protectedBindings: [], schemaHash: deriveSchemaHash(descriptor.canonicalInput, "output"), value: { name: "Sampleworker, Casefixture" } },
      ingressSchemaHash: HASH_A,
    },
  };
}

async function parkAtGate(harness: Awaited<ReturnType<typeof harnessFor>>): Promise<RunRecord> {
  const { database } = harness.authority;
  database.authority.runs.enqueue(queuedRunFor(gateOmissionDescriptor, [{ step: "reading", facts: { value: "typed" } }]));
  const first = claim(database, gateOmissionDescriptor);
  const parked = await executeClaimedRun(harness.deps, { ...first, signal: SIGNAL });
  assert.deepEqual(parked, { state: "parked-gate", runId: RUN_ID, gateId: "approval" });
  const run = database.authority.runs.get(RUN_ID);
  assert.ok(run !== undefined && run.lifecycle.state === "parked-gate");
  return run;
}

function resolveApprovalGate(harness: Awaited<ReturnType<typeof harnessFor>>, parkedRun: RunRecord): void {
  const { database } = harness.authority;
  const gateResult = { schemaHash: deriveSchemaHash(ApprovalSchema, "output"), value: { approved: true } };
  database.authority.gateResults.insert({
    runId: RUN_ID,
    gateId: "approval",
    nodeId: "approval",
    commandId: "cccccccc-0000-4000-8000-000000000000",
    expectedVersion: parkedRun.version,
    resolvedBy: "local-operator",
    resolvedAt: harness.authority.clock.now().toISOString(),
    checkpointFingerprint: deriveGateResultCheckpointFingerprint(gateResult),
    result: gateResult,
  });
  const resumed = database.authority.runs.resume({
    runId: RUN_ID,
    expectedVersion: parkedRun.version,
    startAt: parkedRun.lifecycle.state === "parked-gate" ? parkedRun.lifecycle.resumeAt : undefined,
    now: harness.authority.clock.now().toISOString(),
  });
  assert.equal(resumed.state, "applied");
}

function reportFailure(database: AuthorityDatabase, outcome: Awaited<ReturnType<typeof executeClaimedRun>>, label: string) {
  if (outcome.state === "failed") {
    const failure = database.authority.failures.get(outcome.failureId);
    assert.fail(`${label} failed at ${failure?.nodeId ?? "?"}: ${failure?.summary ?? "?"}`);
  }
}

function markedRowsFor(database: AuthorityDatabase, run: RunRecord) {
  return database.authority.runCheckpoints.listByAttempt(
    gateOmissionDescriptor.id, run.envelope.itemId, "read", run.envelope.attempt,
  );
}

describe("executor step omission", () => {
  it.each(["done", "skipped"] as const)("rolls back the checkpoint when its %s step fact cannot persist", async (outcome) => {
    const asserted = outcome === "skipped";
    const harness = await harnessFor(honestDescriptor);
    const { database, path } = harness.authority;
    database.authority.runs.enqueue(queuedRunFor(honestDescriptor,
      asserted ? [{ step: "reading", facts: { value: "typed" } }] : undefined));
    const claimed = claim(database, honestDescriptor);
    const execution = taskSpanPath(claimed.run.envelope.traceId, NodeIdSchema.parse("read"), 1, claimed.claim.claimGeneration);
    const raw = new DatabaseSync(path);
    try {
      raw.exec(`CREATE TRIGGER reject_completion BEFORE INSERT ON run_state_facts
        WHEN NEW.kind = 'step-finished' AND json_extract(NEW.payload_json, '$.outcome') = '${outcome}'
        BEGIN SELECT RAISE(ABORT, 'injected step completion fault'); END`);
      const [result] = await Promise.allSettled([executeClaimedRun(harness.deps, { ...claimed, signal: SIGNAL })]);

      assert.equal(database.authority.runCheckpoints.latest(honestDescriptor.id, claimed.run.envelope.itemId, "read"), undefined);
      assert.deepEqual(database.authority.runStateFacts.list(RUN_ID).flatMap(({ fact }) =>
        "execution" in fact && fact.execution === execution
          ? [fact.kind === "step-started" ? "started" : fact.outcome] : []),
      asserted ? [] : ["started", "failed"]);
      assert.equal(harness.emitter.events().some(event =>
        event.t === "span.ended" && event.spanPath === execution && event.outcome === outcome), false);
      if (asserted) {
        assert.ok(result.status === "rejected");
        assert.match(String(result.reason), /injected step completion fault/u);
      } else {
        assert.ok(result.status === "fulfilled" && result.value.state === "failed");
      }
    } finally { raw.close(); }
  });

  it.each(["done", "skipped"] as const)("reclaims a checkpoint after its %s step commits before logging", async (outcome) => {
    invocations.length = 0;
    const asserted = outcome === "skipped";
    const harness = await harnessFor(honestDescriptor);
    const { database } = harness.authority;
    database.authority.runs.enqueue(queuedRunFor(honestDescriptor,
      asserted ? [{ step: "reading", facts: { value: "typed" } }] : undefined));
    const first = claim(database, honestDescriptor);
    const execution = taskSpanPath(first.run.envelope.traceId, NodeIdSchema.parse("read"), 1, first.claim.claimGeneration);
    const controller = new AbortController();
    const lost = await executeClaimedRun({ ...harness.deps, emitter: { emit(event) {
      if (event.t === "span.ended" && event.kind === "task" && event.spanPath === execution && event.outcome === outcome) {
        controller.abort(new Error("worker lost after checkpoint completion"));
        throw new Error("injected checkpoint span delivery failure");
      }
      harness.deps.emitter.emit(event);
    } } }, { ...first, signal: controller.signal });
    assert.deepEqual(lost, { state: "abandoned", runId: RUN_ID, reason: "worker lost after checkpoint completion" });
    const checkpoints = () => database.authority.runCheckpoints.listByAttempt(honestDescriptor.id, first.run.envelope.itemId, "read", first.run.envelope.attempt);
    const original = checkpoints();
    assert.equal(original.length, 1);
    assert.equal(original[0]?.assertion !== undefined, asserted);
    assert.equal(database.authority.runStateFacts.list(RUN_ID).filter(({ fact }) =>
      fact.kind === "step-finished" && fact.execution === execution && fact.outcome === outcome).length, 1);
    const afterLoss = database.authority.runs.get(RUN_ID); assert.ok(afterLoss);
    assert.equal(harness.deps.lifecycle.requeue({ commandId: "dddddddd-0000-4000-8000-000000000000", runId: RUN_ID,
      expectedVersion: afterLoss.version, claim: first.claim, cause: "recovery" }).state, "applied");

    const reclaimed = claim(database, honestDescriptor);
    assert.ok(reclaimed.claim.claimGeneration > first.claim.claimGeneration);
    assert.deepEqual(await executeClaimedRun(harness.deps, { ...reclaimed, signal: SIGNAL }), { state: "done", runId: RUN_ID });
    assert.deepEqual(checkpoints(), original);
    assert.deepEqual(invocations, asserted ? ["typed"] : ["observed", "observed!"]);
  });

  it("publishes the producer's output without running the task, and the terminal record cites it as asserted", async () => {
    invocations.length = 0;
    const harness = await harnessFor(honestDescriptor);
    const { database } = harness.authority;
    database.authority.runs.enqueue(queuedRunFor(honestDescriptor, [{ step: "reading", facts: { value: "typed" } }]));
    const claimed = claim(database, honestDescriptor);

    const outcome = await executeClaimedRun(harness.deps, { ...claimed, signal: SIGNAL });
    reportFailure(database, outcome, "run");
    assert.deepEqual(outcome, { state: "done", runId: RUN_ID });
    assert.deepEqual(invocations, ["typed"]);

    const run = database.authority.runs.get(RUN_ID);
    assert.ok(run !== undefined && run.lifecycle.state === "terminal" && run.lifecycle.outcome === "done");
    const result = database.authority.runResults.get(RUN_ID);
    assert.ok(result);
    assert.deepEqual(result.result.value, { folded: "typed!" });
    assert.deepEqual(
      result.dependencies.map((dependency) => [dependency.nodeId, dependency.state]),
      [["read", "asserted"], ["fold", "resolved"]],
    );
    const asserted = result.dependencies.find((dependency) => dependency.nodeId === "read");
    assert.ok(asserted?.state === "asserted");
    assert.equal(asserted.step, "reading");
    assert.equal(asserted.outputSchemaHash, deriveSchemaHash(FixtureIo, "output"));

    const assertedRow = database.authority.runCheckpoints.latest(honestDescriptor.id, run.envelope.itemId, "read");
    assert.ok(assertedRow);
    assert.deepEqual(assertedRow.assertion, { step: "reading", assertedAt: asserted.assertedAt });
    assert.deepEqual(assertedRow.output.value, { disposition: "typed", providerState: "typed" });
    assert.deepEqual(assertedRow.provenance.map(({ path, source }) => [path, source]), [["disposition", "operator"], ["providerState", "operator"]]);
    const foldRow = database.authority.runCheckpoints.latest(honestDescriptor.id, run.envelope.itemId, "fold");
    assert.ok(foldRow);
    assert.equal(foldRow.assertion, undefined);

    const trace = TraceIdSchema.parse(run.envelope.traceId);
    const node = (id: string) => NodeIdSchema.parse(id);
    const spans = harness.emitter.events().map((event) => [event.t, event.spanPath, "outcome" in event ? event.outcome : ""]);
    assert.deepEqual(spans, [
      ["span.started", taskSpanPath(trace, node("read"), 1, 1), ""],
      ["span.ended", taskSpanPath(trace, node("read"), 1, 1), "skipped"],
      ["span.started", taskSpanPath(trace, node("fold"), 1, 1), ""],
      ["data.observed", taskSpanPath(trace, node("fold"), 1, 1), ""],
      ["span.ended", taskSpanPath(trace, node("fold"), 1, 1), "done"],
      ["span.ended", trace, "done"],
    ]);
    const skip = harness.emitter.events().find((event) => event.t === "span.ended" && "outcome" in event && event.outcome === "skipped");
    assert.ok(skip !== undefined && skip.t === "span.ended" && "notRunReason" in skip);
    assert.equal(skip.notRunReason, "operator-asserted");
  });

  it("runs every node as before when no step is omitted", async () => {
    invocations.length = 0;
    const harness = await harnessFor(honestDescriptor);
    const { database } = harness.authority;
    database.authority.runs.enqueue(queuedRunFor(honestDescriptor));
    const claimed = claim(database, honestDescriptor);
    const outcome = await executeClaimedRun(harness.deps, { ...claimed, signal: SIGNAL });
    reportFailure(database, outcome, "run");
    assert.deepEqual(outcome, { state: "done", runId: RUN_ID });
    assert.deepEqual(invocations, ["observed", "observed!"]);
    const result = database.authority.runResults.get(RUN_ID);
    assert.deepEqual(result?.dependencies.map((dependency) => dependency.state), ["resolved", "resolved"]);
  });

  it("names a typed dependency in the scope a node binds from, and none when nothing is typed", async () => {
    for (const [stepOmissions, expected] of [[[{ step: "reading", facts: { value: "typed" } }], ["read"]], [undefined, undefined]] as const) {
      foldScopesAsserted.length = 0;
      const harness = await harnessFor(honestDescriptor);
      const { database } = harness.authority;
      database.authority.runs.enqueue(queuedRunFor(honestDescriptor, stepOmissions));
      const outcome = await executeClaimedRun(harness.deps, { ...claim(database, honestDescriptor), signal: SIGNAL });
      assert.deepEqual(outcome, { state: "done", runId: RUN_ID });
      assert.ok(foldScopesAsserted.length > 0);
      for (const seen of foldScopesAsserted) assert.deepEqual(seen, expected);
    }
  });

  it("fails the asserted node by name when its producer returns a value the output schema refuses", async () => {
    const harness = await harnessFor(lyingDescriptor);
    const { database } = harness.authority;
    database.authority.runs.enqueue(queuedRunFor(lyingDescriptor, [{ step: "reading", facts: { value: "typed" } }]));
    const claimed = claim(database, lyingDescriptor);
    const outcome = await executeClaimedRun(harness.deps, { ...claimed, signal: SIGNAL });
    assert.equal(outcome.state, "failed");
    const run = database.authority.runs.get(RUN_ID);
    assert.ok(run !== undefined && run.lifecycle.state === "terminal");
    const failureId = run.lifecycle.state === "terminal" ? run.lifecycle.failureId : undefined;
    assert.ok(failureId !== undefined);
    const failure = database.authority.failures.get(failureId);
    assert.deepEqual(database.authority.runCheckpoints.listByAttempt(lyingDescriptor.id, QUEUED_RUN.envelope.itemId, "read", 1), []);
    assert.equal(failure?.nodeId, "read");
    assert.match(failure?.summary ?? "", /producer for node "read" returned a value the node's output schema refuses at: disposition, providerState/u);
  });

  it("terminalizes as an entry-validation failure when an executing node would read a node the omission leaves unread", async () => {
    const harness = await harnessFor(bareDescriptor);
    const { database } = harness.authority;
    database.authority.runs.enqueue(queuedRunFor(bareDescriptor, [{ step: "reading", facts: { value: "typed" } }]));
    const claimed = claim(database, bareDescriptor);
    const outcome = await executeClaimedRun(harness.deps, { ...claimed, signal: SIGNAL });
    assert.equal(outcome.state, "failed");
    const run = database.authority.runs.get(RUN_ID);
    assert.ok(run !== undefined && run.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed");
    const failureId = run.lifecycle.state === "terminal" ? run.lifecycle.failureId : undefined;
    assert.ok(failureId !== undefined);
    const failure = database.authority.failures.get(failureId);
    assert.match(failure?.summary ?? "", /step omission refused \[dependency-omitted\]: node "fold" \(step "folding"\) reads "read"/u);
  });

  it("fails an asserted node by name when it also declares an artifact projection — an assertion projects nothing", async () => {
    const harness = await harnessFor(projectingDescriptor);
    const { database } = harness.authority;
    database.authority.runs.enqueue(queuedRunFor(projectingDescriptor, [{ step: "reading", facts: { value: "typed" } }]));
    const claimed = claim(database, projectingDescriptor);
    const outcome = await executeClaimedRun(harness.deps, { ...claimed, signal: SIGNAL });
    assert.equal(outcome.state, "failed");
    const run = database.authority.runs.get(RUN_ID);
    assert.ok(run !== undefined && run.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed");
    const failureId = run.lifecycle.state === "terminal" ? run.lifecycle.failureId : undefined;
    assert.ok(failureId !== undefined);
    const failure = database.authority.failures.get(failureId);
    assert.equal(failure?.nodeId, "read");
    assert.match(failure?.summary ?? "", /node "read" declares artifact projections and cannot be asserted/u);
  });

  it("an assertion never replays as an observation across a resume that no longer omits the step", async () => {
    const harness = await harnessFor(honestDescriptor);
    const { database } = harness.authority;
    database.authority.runs.enqueue(queuedRunFor(honestDescriptor, [{ step: "reading", facts: { value: "typed" } }]));
    const first = claim(database, honestDescriptor);
    const firstOutcome = await executeClaimedRun(harness.deps, { ...first, signal: SIGNAL });
    assert.deepEqual(firstOutcome, { state: "done", runId: RUN_ID });

    const rows = database.authority.runCheckpoints.listByAttempt(honestDescriptor.id, QUEUED_RUN.envelope.itemId, "read", 1);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.assertion?.step, "reading");
    database.authority.runs.enqueue(secondRunFor(honestDescriptor, "fold"));
    const second = claim(database, honestDescriptor);
    const outcome = await executeClaimedRun(harness.deps, { ...second, signal: SIGNAL });
    assert.equal(outcome.state, "failed");
    const run = database.authority.runs.get(UUID_4);
    assert.ok(run !== undefined && run.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed");
    const failureId = run.lifecycle.state === "terminal" ? run.lifecycle.failureId : undefined;
    assert.ok(failureId !== undefined);
    const failure = database.authority.failures.get(failureId);
    assert.match(
      failure?.summary ?? "",
      /latest checkpoint is an operator assertion for omitted step "reading", and this run does not omit that step; an assertion never replays as an observation/u,
    );
  });

  it("an ordinary second run with no omission and no startAt executes the node fresh, writing an unmarked row", async () => {
    invocations.length = 0;
    const harness = await harnessFor(honestDescriptor);
    const { database } = harness.authority;
    database.authority.runs.enqueue(queuedRunFor(honestDescriptor, [{ step: "reading", facts: { value: "typed" } }]));
    const first = claim(database, honestDescriptor);
    const firstOutcome = await executeClaimedRun(harness.deps, { ...first, signal: SIGNAL });
    assert.deepEqual(firstOutcome, { state: "done", runId: RUN_ID });
    invocations.length = 0;

    database.authority.runs.enqueue(secondRunFor(honestDescriptor));
    const second = claim(database, honestDescriptor);
    const outcome = await executeClaimedRun(harness.deps, { ...second, signal: SIGNAL });
    reportFailure(database, outcome, "second run");
    assert.deepEqual(outcome, { state: "done", runId: UUID_4 });

    assert.deepEqual(invocations, ["observed", "observed!"]);

    const rows = database.authority.runCheckpoints.listByAttempt(honestDescriptor.id, QUEUED_RUN.envelope.itemId, "read", 2);
    assert.equal(rows.length, 1, "the second attempt wrote exactly one row for \"read\"");
    assert.equal(rows[0]?.assertion, undefined, "the fresh observation carries no assertion marker");
    assert.equal(rows[0]?.runId, UUID_4);
  });

  it("an asserted node upstream of a gate republishes its single marked row across resume", async () => {
    invocations.length = 0;
    const harness = await harnessFor(gateOmissionDescriptor);
    const { database } = harness.authority;
    const parkedRun = await parkAtGate(harness);
    assert.deepEqual(invocations, []);
    assert.equal(parkedRun.lifecycle.state === "parked-gate" ? parkedRun.lifecycle.resumeAt : undefined, "fold");

    const beforeResume = markedRowsFor(database, parkedRun);
    assert.equal(beforeResume.length, 1, "the parked attempt holds exactly ONE marked row for \"read\"");
    const firstAssertedAt = beforeResume[0]?.assertion?.assertedAt;
    assert.ok(firstAssertedAt !== undefined);
    assert.deepEqual(beforeResume[0]?.assertion, { step: "reading", assertedAt: firstAssertedAt });

    resolveApprovalGate(harness, parkedRun);
    const second = claim(database, gateOmissionDescriptor);
    assert.equal(second.claim.claimGeneration, 2, "the resume is a NEW claim of the same attempt");
    const outcome = await executeClaimedRun(harness.deps, { ...second, signal: SIGNAL });
    reportFailure(database, outcome, "resumed run");
    assert.deepEqual(outcome, { state: "done", runId: RUN_ID });

    assert.deepEqual(invocations, ["typed"]);

    const afterResume = markedRowsFor(database, parkedRun);
    assert.equal(afterResume.length, 1, "the resume did not mint a second row for the asserted node");
    assert.deepEqual(afterResume[0], beforeResume[0], "the republished row is the parked row, unchanged");
    const assertion = beforeResume[0];
    assert.ok(assertion);
    const replay = database.authority.timelineEvents.page({ runId: RUN_ID }).filter((row) =>
      row.payload.kind === "checkpoint-replayed" && row.payload.checkpoint.nodeId === "read");
    assert.equal(replay.length, 1);
    const payload = replay[0]?.payload;
    assert.ok(payload?.kind === "checkpoint-replayed");
    assert.equal(payload.claimGeneration, 2);
    assert.deepEqual(payload.checkpoint, timelineCheckpointReference(assertion));
    const recorded = database.authority.timelineEvents.page({ runId: RUN_ID }).filter((row) =>
      row.payload.kind === "checkpoint-recorded" && row.payload.checkpoint.nodeId === "read");
    assert.equal(recorded.length, 1, "resume must not claim a second assertion observation");

    const result = database.authority.runResults.get(RUN_ID);
    assert.ok(result !== undefined);
    const readDependency = result.dependencies.find((dependency) => dependency.nodeId === "read");
    assert.ok(readDependency?.state === "asserted");
    assert.equal(readDependency.step, "reading");
    assert.equal(readDependency.outputSchemaHash, beforeResume[0]?.output.schemaHash);

    const run = database.authority.runs.get(RUN_ID);
    assert.ok(run !== undefined && run.lifecycle.state === "terminal" && run.lifecycle.outcome === "done");
  });

  it("refuses to terminalize when a SECOND marked row binds the same assertion at the attempt", async () => {
    invocations.length = 0;
    const harness = await harnessFor(gateOmissionDescriptor);
    const { database } = harness.authority;
    const parkedRun = await parkAtGate(harness);
    const parkedRow = markedRowsFor(database, parkedRun)[0];
    assert.ok(parkedRow !== undefined);

    database.authority.runCheckpoints.insert({ ...parkedRow, claimGeneration: 2 });
    assert.equal(markedRowsFor(database, parkedRun).length, 2, "the fixture must actually hold two marked rows");

    resolveApprovalGate(harness, parkedRun);
    const second = claim(database, gateOmissionDescriptor);
    await assert.rejects(
      executeClaimedRun(harness.deps, { ...second, signal: SIGNAL }),
      /terminal dependency read is marked asserted for step reading but 2 marked checkpoint row\(s\) bind that assertion at the terminal attempt/u,
    );
    const run = database.authority.runs.get(RUN_ID);
    assert.ok(run !== undefined && run.lifecycle.state !== "terminal");
    assert.equal(database.authority.runResults.get(RUN_ID), undefined);
  });
});

describe("executor step omission under an input condition", () => {
  it("leaves a produced node this input never runs skipped by its condition, without calling its producer", async () => {
    produced.length = 0;
    invocations.length = 0;
    const harness = await harnessFor(bothProducedDescriptor);
    const { database } = harness.authority;
    database.authority.runs.enqueue(queuedRunFor(bothProducedDescriptor, [{ step: "reading", facts: { value: "typed" } }]));
    const outcome = await executeClaimedRun(harness.deps, { ...claim(database, bothProducedDescriptor), signal: SIGNAL });
    assert.deepEqual(outcome, { state: "done", runId: RUN_ID });
    assert.deepEqual([produced, invocations], [["read"], ["typed"]]);
    const result = database.authority.runResults.get(RUN_ID);
    assert.deepEqual(result?.dependencies.map((dependency) => [dependency.nodeId, dependency.state, dependency.state === "not-run" ? dependency.reason : undefined]),
      [["read", "asserted", undefined], ["other", "not-run", "condition-false"], ["fold", "resolved", undefined]]);
    assert.equal(database.authority.runCheckpoints.latest(bothProducedDescriptor.id, QUEUED_RUN.envelope.itemId, "other"), undefined);
  });

  it("refuses typed values when this input runs none of the nodes they stand for", async () => {
    produced.length = 0;
    invocations.length = 0;
    const harness = await harnessFor(otherOnlyDescriptor);
    const { database } = harness.authority;
    database.authority.runs.enqueue(queuedRunFor(otherOnlyDescriptor, [{ step: "reading", facts: { value: "typed" } }]));
    const outcome = await executeClaimedRun(harness.deps, { ...claim(database, otherOnlyDescriptor), signal: SIGNAL });
    assert.equal(outcome.state, "failed");
    assert.deepEqual([produced, invocations], [[], []]);
    const run = database.authority.runs.get(RUN_ID);
    const failureId = run?.lifecycle.state === "terminal" ? run.lifecycle.failureId : undefined;
    assert.ok(failureId !== undefined);
    assert.match(database.authority.failures.get(failureId)?.summary ?? "", /step "reading" carries typed values, but this input runs none of the nodes they stand for \(other\)/u);
  });
});
