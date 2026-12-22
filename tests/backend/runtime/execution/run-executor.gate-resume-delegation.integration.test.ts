import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it, vi } from "vitest";
import { createDeterministicI9Driver } from "../../../../src/backend/systems/i9/driver/fake.js";
import { canonicalChildExecution } from "../../../support/helpers/backend/canonical-child-execution.js";
import { createOcrReviewWorld } from "../../../support/helpers/backend/ocr-review-world.js";
import { DelegationTerminalEvidenceSchema, terminalEvidenceResult } from "../../../../src/models/run/result.js";
import { I9ReadSection2Signer, type I9SignerOutput } from "../../../../src/models/systems/i9/read-section2-signer.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { READ_AT } from "../../../support/fixtures/ocr/source-pages.js";
import { sessionFactoryHarness } from "../../../support/helpers/executor-sessions.js";

const world = createOcrReviewWorld();
afterEach(world.cleanup);

async function resumeWithJoinedSigner(lookup: I9SignerOutput, superseded: boolean) {
  const driver = createDeterministicI9Driver({ lookup, now: READ_AT });
  const sessions = sessionFactoryHarness({ i9: () => driver });
  const f = await world.fixture({ record: true, release: true, formType: "i9", lookupNames: ["Example, Avery"], sessions });
  const { dependencies, runs, ocrReviews, failures } = f.database.authority;
  const runId = f.run.envelope.runId;
  assert.ok(f.result.run?.lifecycle.state === "parked-gate" && f.result.run.lifecycle.gateId === "approve-records");
  const retained = dependencies.evidence(runId, "lookup-signers");
  assert.equal(retained.edgeId, "ocr-signers");
  assert.equal(retained.children.length, 1);
  const [child] = retained.children;
  assert.ok(child?.run.lifecycle.state === "terminal" && child.run.lifecycle.outcome === "done");
  assert.deepEqual(child.result.result.value, lookup);
  assert.equal(f.canonical.kernel.execute(f.command("correct-ocr-record", 1)).state, "applied");
  const approval = f.approval();
  assert.equal(f.canonical.kernel.execute(approval).state, "applied");
  const snapshot = ocrReviews.snapshot(approval.commandId);
  assert.ok(snapshot);
  const children = runs.listChildren(runId);
  const { childRuns } = f.canonical;
  const resolveTarget = childRuns.resolveTarget?.bind(childRuns);
  assert.ok(resolveTarget);
  const target = resolveTarget("i9-lookup");
  assert.equal(child.run.envelope.contractFingerprint, target.contractFingerprint);
  const upgraded = { ...target, contractFingerprint: FingerprintSchema.parse("a".repeat(64)) };
  assert.notEqual(target.contractFingerprint, upgraded.contractFingerprint);
  const resolverSpy = superseded ? vi.spyOn(childRuns, "resolveTarget") : undefined;
  resolverSpy?.mockImplementation(id => id === target.id ? upgraded : resolveTarget(id));
  const resumed = await f.canonical.execute(f.run, new AbortController().signal)
    .finally(() => { resolverSpy?.mockRestore(); });
  assert.deepEqual(driver.events, ["lookup"]);
  assert.deepEqual(runs.listChildren(runId), children);
  assert.deepEqual(dependencies.evidence(runId, "lookup-signers"), retained);
  assert.deepEqual(ocrReviews.snapshot(approval.commandId), snapshot);
  assert.ok(resumed.run?.lifecycle.state === "terminal");
  return { lifecycle: resumed.run.lifecycle, failures };
}

it.each([
  I9ReadSection2Signer.example,
  { i9Status: "unsigned", signerName: "" },
] as const satisfies readonly I9SignerOutput[])("refuses an approved OCR resume with a superseded $i9Status signer child", async lookup => {
  const { lifecycle, failures } = await resumeWithJoinedSigner(lookup, true);
  assert.ok(lifecycle.outcome === "failed" && lifecycle.failureId);
  const failure = failures.get(lifecycle.failureId);
  assert.ok(failure);
  assert.equal(failure.code, "RUN_CONTINUATION_REFUSED");
  assert.match(failure.summary, /ocr-i9-lookup-signer-revision-changed/u);
});

it("resumes approved OCR with the exact current signer child", async () => {
  const { lifecycle } = await resumeWithJoinedSigner(I9ReadSection2Signer.example, false);
  assert.equal(lifecycle.outcome, "done");
});

it.each([
  I9ReadSection2Signer.example,
  { i9Status: "unsigned", signerName: "" },
] as const satisfies readonly I9SignerOutput[])("refuses OCR approval with a superseded $i9Status signer child", async lookup => {
  const driver = createDeterministicI9Driver({ lookup, now: READ_AT });
  const sessions = sessionFactoryHarness({ i9: () => driver });
  const f = await world.fixture({ record: true, release: true, formType: "i9", lookupNames: ["Example, Avery"], sessions });
  const { dependencies, gateResults, ocrReviews, runs } = f.database.authority;
  const runId = f.run.envelope.runId;
  assert.equal(f.canonical.kernel.execute(f.command("correct-ocr-record", 1)).state, "applied");
  const parked = runs.get(runId);
  assert.ok(parked?.lifecycle.state === "parked-gate" && parked.lifecycle.gateId === "approve-records");
  const retained = dependencies.evidence(runId, "lookup-signers");
  assert.equal(retained.edgeId, "ocr-signers");
  assert.equal(retained.children.length, 1);
  const [child] = retained.children;
  assert.ok(child?.run.lifecycle.state === "terminal" && child.run.lifecycle.outcome === "done");
  assert.deepEqual(child.result.result.value, lookup);
  const children = runs.listChildren(runId);

  const target = f.resolve("i9-lookup");
  assert.ok(target);
  assert.equal(child.run.envelope.contractFingerprint, target.contractFingerprint);
  const upgraded = { ...target, contractFingerprint: FingerprintSchema.parse("a".repeat(64)) };
  assert.notEqual(upgraded.contractFingerprint, target.contractFingerprint);
  const { kernel } = canonicalChildExecution(f.harness.deps, f.database, f.path,
    id => id === target.id ? upgraded : f.resolve(id));

  const refused = kernel.execute(f.approval());
  assert.equal(refused.state, "rejected");
  assert.equal(refused.code, "OCR_REVIEW_REFUSED");
  assert.deepEqual(ocrReviews.snapshots(runId), []);
  assert.deepEqual(gateResults.listByRun(runId), []);
  assert.deepEqual(runs.get(runId), parked);
  assert.deepEqual(runs.listChildren(runId), children);
  assert.deepEqual(dependencies.evidence(runId, "lookup-signers"), retained);
  assert.deepEqual(driver.events, ["lookup"]);
});

for (const mutation of ["missing-proof", "foreign-parent", "altered-schema", "changed-after-plan"] as const) {
  it(`refuses ${mutation} child proof before replaying an approved same-run gate resume`, async () => {
    const f = await world.fixture({ record: true, release: true });
    assert.equal(f.canonical.kernel.execute(f.command("correct-ocr-record", 1)).state, "applied");
    const approval = f.approval();
    assert.equal(f.canonical.kernel.execute(approval).state, "applied");
    const snapshot = f.database.authority.ocrReviews.snapshot(approval.commandId); assert.ok(snapshot);
    const manifests = f.database.authority.delegationManifests.listByParentRun(f.run.envelope.runId);
    const children = manifests.flatMap(manifest => manifest.children.map(child => f.database.authority.runs.get(child.childRunId)));
    let childCalls = 0, reads = 0;
    const execute = f.canonical.childRuns.executeChildRuns.bind(f.canonical.childRuns);
    f.canonical.childRuns.executeChildRuns = context => { childCalls += 1; return execute(context); };
    const transact = f.database.withAuthorityTransaction.bind(f.database);
    f.database.withAuthorityTransaction = work => transact(repositories => work({ ...repositories,
      ...(mutation === "missing-proof" ? {
        delegationManifests: { ...repositories.delegationManifests, listByParentRun: parentRunId =>
          parentRunId === f.run.envelope.runId ? [] : repositories.delegationManifests.listByParentRun(parentRunId) },
        lifecycleJournal: { ...repositories.lifecycleJournal,
          listDelegationInvocations: parentRunId => parentRunId === f.run.envelope.runId ? [] : repositories.lifecycleJournal.listDelegationInvocations(parentRunId),
          listCheckedDelegationInvocations: parentRunId => parentRunId === f.run.envelope.runId ? [] : repositories.lifecycleJournal.listCheckedDelegationInvocations(parentRunId) },
      } : {}),
      dependencies: { ...repositories.dependencies, evidence: (parentRunId, nodeId) => {
        const evidence = repositories.dependencies.evidence(parentRunId, nodeId);
        if (parentRunId !== f.run.envelope.runId || nodeId !== "read-pages") return evidence;
        reads += 1;
        if (mutation === "changed-after-plan" && reads === 1) return evidence;
        return DelegationTerminalEvidenceSchema.parse(mutation === "foreign-parent"
          ? { ...evidence, parentRunId: randomUUID() }
          : { ...evidence, manifest: { ...evidence.manifest, resultSchemaHash: "a".repeat(64) } });
      }, ...(mutation === "missing-proof" ? { listByParentRun: (parentRunId: string) =>
        parentRunId === f.run.envelope.runId ? [] : repositories.dependencies.listByParentRun(parentRunId) } : {}) },
    }));
    try {
      const resumed = await f.canonical.execute(f.run, new AbortController().signal);
      assert.ok(resumed.run?.lifecycle.state === "terminal" && resumed.run.lifecycle.outcome === "failed");
      const failure = resumed.outcomes.find(outcome => outcome.state === "failed"); assert.ok(failure?.state === "failed");
      assert.equal(f.database.authority.failures.get(failure.failureId)?.code, "RUN_CONTINUATION_REFUSED");
      assert.equal(childCalls, 0);
      const result = f.database.authority.runResults.get(f.run.envelope.runId); assert.ok(result);
      assert.equal(terminalEvidenceResult(result)?.kind, "failed-evidence");
    } finally { f.database.withAuthorityTransaction = transact; f.canonical.childRuns.executeChildRuns = execute; }
    assert.deepEqual(f.database.authority.delegationManifests.listByParentRun(f.run.envelope.runId), manifests);
    assert.deepEqual(manifests.flatMap(manifest => manifest.children.map(child => f.database.authority.runs.get(child.childRunId))), children);
    assert.deepEqual(f.database.authority.ocrReviews.snapshot(approval.commandId), snapshot);
  });
}
