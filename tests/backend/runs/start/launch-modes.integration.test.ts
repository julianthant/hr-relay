import { requireLifecycleApplied } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { onbaseWorkflow } from "../../../../src/workflows/onbase/workflow.js";
import { WorkflowIdSchema } from "../../../../src/rules/identity/ids.js";
import { PUBLIC_WORKFLOW_DESCRIPTORS, publicWorkflowDescriptor, readableWorkflowDescriptor } from "../../../../src/backend/app/registries/workflow-descriptors.js";
import { EmergencyContactInputSchema } from "../../../../src/models/workflows/emergency-contact/input.js";
import { OCR_INPUT_EXAMPLE } from "../../../../src/models/workflows/ocr/input.js";
import assert from "node:assert/strict";
import { composeRuntimePreflight } from "../../../../src/backend/app/preflight/runtime-admission.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { claimWithPreflight } from "../../../../src/backend/app/preflight/worker-admission.js";
import { selectRunRuntime } from "../../../../src/backend/runs/settings/run-settings.js";
import { initialProtectedStoreRecord } from "../../../../src/models/config/protected-settings.js";
import { boundProfileCredentials } from "../../../support/helpers/admission-fixture.js";
import { healthyRuntimePreflightRunners } from "../../../support/fixtures/preflight-seams.js";
import { testWorkerLifetime } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { it } from "vitest";
import { launchModes, launchRefusal } from "../../../../src/backend/runs/start/launch-modes.js";
import { defineTaskContract } from "../../../../src/models/task/task-contract.js";
import { sourceBoundHarness } from "../../../support/fixtures/integration/source-bound-fixtures.js";
import { oneTimeWriteDescriptor, unverifiedWriteDescriptor, writeFixtureDescriptorWithoutDryRunArm } from "../../../support/fixtures/write-sequencer-descriptors.js";
import { WRITE_FIXTURE_EID, WriteFixtureCommit } from "../../../support/fixtures/write-sequencer-contracts.js";
import { childWriteRecoveryRoot } from "../../../support/fixtures/child-execution-write-workflow.js";
import { compileWorkflow, defineWorkflow } from "../../../../src/workflow-kit/workflow-definition.js";
import { bindWorkflowDelegationTargets } from "../../../../src/workflow-kit/workflow.js";
import { UUID_4 } from "../../../support/fixtures/phase1c-contract-fixtures.js";

const hold = { state: "preview-only" as const, reason: "The saved draft cannot be verified.", stopPoint: "Stops before Save." };

function candidate(launch?: typeof hold, dryRun: "unsupported" | "stop-after-prepare" = "stop-after-prepare", id = WriteFixtureCommit.id) {
  const { title, effect, input, output, errorCodes, subject, scenarios, writeSafety, example } = WriteFixtureCommit;
  return oneTimeWriteDescriptor(defineTaskContract({ id, title, effect, input, output, errorCodes, subject, scenarios, writeSafety, example,
    ...(launch === undefined ? {} : { launch }) }), { dryRun });
}

it("blocks both modes when a commit has no capability declaration", () => {
  const descriptor = candidate();
  const modes = launchModes(descriptor);
  assert.equal(modes.state, "unverified");
  assert.equal(modes.supportsDryRun, true);
  assert.match(launchRefusal(descriptor, false) ?? "", /Cannot verify/u);
  assert.match(launchRefusal(descriptor, true) ?? "", /Cannot verify/u);
});

it.each(["missing", "preview-only"])("blocks %s metadata before unsupported dry-run advice or plan storage", async state => {
  const descriptor = state === "missing" ? unverifiedWriteDescriptor() : candidate(hold, "unsupported");
  const h = await sourceBoundHarness(descriptor, undefined, undefined, { admitTestSubject: async () => assert.fail("unexpected test subject lookup") });
  try {
    const message = "Cannot verify how this workflow can start";
    assert.deepEqual(launchModes(descriptor), { state: "unverified", supportsDryRun: false, reason: message });
    const { planner } = h;
    assert.ok(typeof planner.prepareAndPlan === "function");
    for (const dryRun of [false, true]) {
      assert.throws(() => h.proposal(undefined, undefined, dryRun), { message });
      await assert.rejects(planner.prepareAndPlan({ workflowId: descriptor.id, submissions: [], dryRun,
        rerunSource: { runId: UUID_4, expectedVersion: 1, intent: "rerun", selectedStepKeys: [] } }, new AbortController().signal), { message });
    }
    await assert.rejects(planner.prepareAndPlan({ workflowId: descriptor.id, submissions: [{}], dryRun: true, testSubject: "synthetic" },
      new AbortController().signal), { message });
    assert.deepEqual(h.planIds.minted(), []);
    assert.deepEqual(h.queueRoots, []);
  } finally { await h.dispose(); }
});

it("keeps live Start available when only preview is unsupported", async () => {
  const h = await sourceBoundHarness(writeFixtureDescriptorWithoutDryRunArm);
  try {
    assert.deepEqual(launchModes(h.descriptor), { state: "live", supportsDryRun: false });
    const preview = h.proposal(undefined, undefined, true);
    assert.equal(preview.refused[0].code, "dry-run-unsupported");
    assert.match(preview.refused[0].message, /declares dryRun:"unsupported"/u);
    assert.equal(h.start(h.proposal()).envelope.dryRun, false);
  } finally { await h.dispose(); }
});

it("carries a delegated preview boundary to the parent without authorizing live work", () => {
  const parent = compileWorkflow({ ...childWriteRecoveryRoot.definition }).descriptor;
  bindWorkflowDelegationTargets([parent, candidate(hold)]);
  assert.deepEqual(launchModes(parent), { ...hold, supportsDryRun: true });
  assert.equal(launchRefusal(parent, false), hold.reason);
  assert.equal(launchRefusal(parent, true), undefined);
});

it("refuses direct live Start and Rerun before planning and preserves explicit preview", async () => {
  const h = await sourceBoundHarness();
  try {
    h.registerDescriptor(candidate(hold));
    assert.deepEqual(launchModes(h.descriptor), { ...hold, supportsDryRun: true });
    assert.throws(() => h.proposal(), { message: hold.reason });
    await assert.rejects(h.planner.prepareAndPlan?.({ workflowId: h.descriptor.id, submissions: [], dryRun: false,
      rerunSource: { runId: UUID_4, expectedVersion: 1, intent: "rerun", selectedStepKeys: [] } },
    new AbortController().signal) ?? assert.fail("missing prepared planner"),
    { code: "target-not-found", message: "Rerun source does not exist" });
    assert.deepEqual(h.planIds.minted(), []);
    assert.deepEqual(h.queueRoots, []);
    const preview = h.proposal(undefined, undefined, true);
    assert.equal(preview.dryRun, true);
    assert.equal(preview.planned.length, 1);
    assert.equal(h.start(preview).envelope.dryRun, true);
  } finally { await h.dispose(); }
});

it("rechecks a reviewed live plan against a newly held commit before enqueue", async () => {
  const h = await sourceBoundHarness();
  try {
    const plan = h.proposal();
    assert.equal(plan.dryRun, false);
    h.registerDescriptor(candidate(hold));
    const result = await h.kernel.executeStart(h.command(plan));
    assert.ok(result.state === "rejected");
    assert.equal(result.code, "policy-refused");
    assert.equal(result.message, hold.reason);
    assert.equal(h.database.authority.startPlans.get(plan.startPlanId)?.consumedBy, undefined);
    assert.deepEqual(h.database.authority.runs.listByWorkflow(h.descriptor.id), []);
    assert.deepEqual(h.queueRoots, []);
  } finally { await h.dispose(); }
});

it.each([false, true])("checks queued work after a same-fingerprint preview restriction, dry run %s", async dryRun => {
  const h = await sourceBoundHarness();
  try {
    const original = h.start(h.proposal(undefined, undefined, dryRun));
    const { workflow, runId, contractFingerprint } = original.envelope;
    h.registerDescriptor(candidate(hold));
    assert.equal(h.descriptor.contractFingerprint, contractFingerprint);
    const { database, clock, profile, descriptors } = h;
    const preflight = composeRuntimePreflight({ database, clock, descriptors, descriptorSetHash: contractFingerprint,
      admission: profile.admission, credentials: boundProfileCredentials(profile.admission), repoRoot: profile.workspace,
      isolation: rebuildRuntimeIsolation, environment: {}, protectedSecrets: { read: () => initialProtectedStoreRecord() },
      runnerFactory: healthyRuntimePreflightRunners });
    const { workerId } = testWorkerLifetime(database, workflow, 1);
    const request = { commandId: h.ids.uuid(), workflow, workerId, runtimeConfig: selectRunRuntime(database.authority) };
    const prepared: string[] = [];
    const result = await claimWithPreflight({ preflight, signal: new AbortController().signal, candidateCurrent: () => true,
      claim: admit => h.lifecycle.claimNext(request, admit), prepareRun: async run => { prepared.push(run.envelope.runId); } });
    if (dryRun) {
      assert.ok(result.state === "applied");
      assert.equal(result.run.envelope.runId, runId);
      assert.equal(result.run.envelope.dryRun, true);
      assert.deepEqual(prepared, [runId]);
    } else {
      assert.deepEqual(result, { state: "refused", refusal: { reason: "none-eligible" } });
      const direct = await claimWithPreflight({ preflight, signal: new AbortController().signal, candidateCurrent: () => true,
        claim: admit => {
          admit(original);
          return assert.fail("held run reached claim");
        },
        prepareRun: async () => assert.fail("held run opened resources") });
      assert.deepEqual(direct, { state: "preflight-refused", reason: "blocked", code: "PREFLIGHT_BLOCKED", runId });
      assert.deepEqual(h.fresh(original), original);
      assert.equal(database.authority.lifecycleJournal.getCommand(request.commandId), undefined);
      assert.deepEqual(prepared, []);
    }
    assert.equal(h.browserOpens(), 0);
    assert.deepEqual(h.world.events, []);
    if (result.state === "applied") {
      assert.equal(h.lifecycle.requeue({ commandId: h.ids.uuid(), runId: result.run.envelope.runId, expectedVersion: result.run.version,
        claim: { workerId, claimGeneration: result.run.claimGeneration }, cause: "reassign" }).state, "applied");
    }
  } finally { await h.dispose(); }
});

it("refuses a live parent before enqueue when its registered child is preview-only", async () => {
  const parent = compileWorkflow({ ...childWriteRecoveryRoot.definition }).descriptor;
  const child = candidate(hold);
  const h = await sourceBoundHarness(parent, undefined, undefined, { childDescriptors: [child] });
  try {
    assert.throws(() => h.planner.plan({ workflowId: parent.id, submissions: [{ eid: WRITE_FIXTURE_EID }], dryRun: false }), { message: hold.reason });
    assert.deepEqual(h.planIds.minted(), []);
    assert.deepEqual(h.database.authority.runs.listByWorkflow(parent.id), []);
    assert.deepEqual(h.queueRoots, []);
  } finally { await h.dispose(); }
});

it("keeps the installed launch holds limited to New Hire and Oath Upload", () => {
  const held = PUBLIC_WORKFLOW_DESCRIPTORS.filter(descriptor => launchRefusal(descriptor, false) !== undefined);
  assert.deepEqual(held.map(descriptor => descriptor.id).sort(), ["oath-upload", "onboarding"]);
  for (const descriptor of held) assert.equal(launchRefusal(descriptor, true), undefined);
  const signature = publicWorkflowDescriptor("oath-signature");
  assert.ok(signature);
  assert.equal(launchRefusal(signature, false), undefined);
  assert.equal(launchRefusal(signature, false, { edgeId: "signature" }), "Oath Upload requires a dry run");
  assert.equal(launchRefusal(signature, true, { edgeId: "signature" }), undefined);
});

it.each(["skip", "file"])("preserves Emergency Contact %s without offering standalone import", onbaseFiling => {
  const contact = publicWorkflowDescriptor("emergency-contact");
  assert.ok(contact);
  const { document, readingId, reading, roster } = OCR_INPUT_EXAMPLE;
  const input = EmergencyContactInputSchema.parse({ document, readingId, reading, roster, onbaseFiling });
  assert.equal(launchRefusal(contact, false, { inputs: [input] }), undefined);
  assert.equal(launchRefusal(contact, true, { inputs: [input] }), undefined);
  assert.equal(publicWorkflowDescriptor("onbase"), undefined);
  assert.equal(EmergencyContactInputSchema.safeParse({ ...input, onbaseFiling: "automatic" }).success, false);
});

it("limits OnBase launch to delegated filing in both modes", () => {
  const filing = readableWorkflowDescriptor("onbase");
  assert.ok(filing);
  for (const dryRun of [true, false]) {
    assert.equal(launchRefusal(filing, dryRun), "OnBase filing requires Emergency Contact or OnBase Import");
    assert.equal(launchRefusal(filing, dryRun, { edgeId: "other" }), "OnBase filing requires Emergency Contact or OnBase Import");
    assert.equal(launchRefusal(filing, dryRun, { edgeId: "onbase-filing" }), undefined);
    assert.equal(launchRefusal(filing, dryRun, { edgeId: "approved-records" }), undefined);
  }
});

it("retains the filing delegation restriction from the workflow definition when its ID changes", () => {
  const filing = compileWorkflow({ ...onbaseWorkflow, id: WorkflowIdSchema.parse("filing-fixture") }).descriptor;
  assert.equal(Object.hasOwn(filing, "requiredDelegation"), false);
  for (const dryRun of [true, false]) {
    assert.equal(launchRefusal(filing, dryRun), "OnBase filing requires Emergency Contact or OnBase Import");
    assert.equal(launchRefusal(filing, dryRun, { edgeId: "other" }), "OnBase filing requires Emergency Contact or OnBase Import");
    assert.equal(launchRefusal(filing, dryRun, { edgeId: "onbase-filing" }), undefined);
    assert.equal(launchRefusal(filing, dryRun, { edgeId: "approved-records" }), undefined);
  }
});

it.each([
  { edgeIds: [], reason: "Filing requires its parent" },
  { edgeIds: [""], reason: "Filing requires its parent" },
  { edgeIds: ["onbase-filing"], reason: " " },
  { edgeIds: ["onbase-filing"], reason: "Filing requires its parent", unexpected: true },
])("refuses invalid definition-only delegation restrictions %j", requiredDelegation => {
  assert.throws(() => defineWorkflow({
    ...onbaseWorkflow, requiredDelegation,
    steps: () => ({ steps: onbaseWorkflow.steps, result: onbaseWorkflow.result }),
  }));
});

it.each([false, true])("checks the composed Oath receipt reader before worker preparation, installed %s", async installed => {
  const upload = publicWorkflowDescriptor("oath-upload");
  assert.ok(upload);
  const h = await sourceBoundHarness();
  try {
    const { database, clock, profile } = h;
    const { envelope } = h.start(h.proposal());
    const receipt = installed ? { inquiryReceipt: { async readAttachment() { return null; } } } : {};
    const preflight = composeRuntimePreflight({ database, clock, descriptors: { resolve: publicWorkflowDescriptor },
      descriptorSetHash: upload.contractFingerprint, admission: profile.admission, credentials: boundProfileCredentials(profile.admission),
      repoRoot: profile.workspace, isolation: rebuildRuntimeIsolation, environment: {}, protectedSecrets: { read: () => initialProtectedStoreRecord() },
      runnerFactory: healthyRuntimePreflightRunners, ...receipt });
    const target = { ...envelope, workflow: upload.id, contractFingerprint: upload.contractFingerprint, resolvedInstance: {} };
    assert.equal(launchRefusal(upload, false, { reader: receipt.inquiryReceipt }), installed ? undefined : "Oath Upload requires a dry run");
    if (installed) assert.equal(preflight.workerScope(target, {}).descriptorFingerprint, upload.contractFingerprint);
    else assert.throws(() => preflight.workerScope(target, {}), /Oath Upload requires a dry run/u);
    assert.equal(preflight.workerScope({ ...target, dryRun: true }, {}).descriptorFingerprint, upload.contractFingerprint);
    assert.equal(h.browserOpens(), 0);
    assert.deepEqual(h.world.events, []);
  } finally { await h.dispose(); }
});

it("returns the launch reason when Retry would create a forbidden live successor", async () => {
  const h = await sourceBoundHarness();
  try {
    const source = h.start(h.proposal());
    const run = requireLifecycleApplied(h.lifecycle.transition({ commandId: h.ids.uuid(),
      runId: source.envelope.runId, expectedVersion: source.version,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: h.clock.now().toISOString() } }));
    h.registerDescriptor(candidate(hold));
    assert.equal(h.descriptor.contractFingerprint, run.envelope.contractFingerprint);
    const caller = candidate({ ...hold, reason: "Caller-only refusal text" });
    assert.equal(caller.contractFingerprint, run.envelope.contractFingerprint);
    const commandId = h.ids.uuid();
    const minted = h.lifecycleIds.minted();
    assert.deepEqual(h.lifecycle.retry({ commandId, runId: run.envelope.runId, expectedVersion: run.version,
      runtimeConfig: selectRunRuntime(h.database.authority) }, caller), { state: "refused", refusal: { reason: "policy-refused" } });
    assert.equal(h.database.authority.lifecycleJournal.getCommand(commandId), undefined);
    const result = h.kernel.execute({ commandId: h.ids.uuid(), requestedAt: h.clock.now().toISOString(),
      requestedBy: "local-operator", source: "dashboard", family: "run", type: "retry",
      target: { runId: run.envelope.runId, expectedVersion: run.version } });
    assert.ok(result.state === "rejected");
    assert.equal(result.code, "policy-refused");
    assert.equal(result.message, hold.reason);
    assert.deepEqual(h.lifecycleIds.minted(), minted);
    assert.equal(h.browserOpens(), 0);
    assert.deepEqual(h.world.events, []);
    assert.equal(h.queueRoots.length, 1);
    assert.deepEqual(h.database.authority.runs.listByWorkflow(h.descriptor.id), [run]);
  } finally { await h.dispose(); }
});
