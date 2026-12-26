import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { readQueueRecordMembers } from "../../../src/backend/runs/queries/ocr-record-members.js";
import { dryRunPreviewForLogs } from "../../../src/backend/runs/queries/run-logs-dry-run.js";
import { workflowModuleOf } from "../../../src/backend/app/registries/workflow-registry.js";
import { deriveTerminalFailureDigest, readRunPreviewResult, RunDelegatedDryRunPreviewResultSchema, terminalEvidenceResult } from "../../../src/models/run/result.js";
import { CrmOathWitnessSchema, type CrmReadOathWitness } from "../../../src/models/systems/crm/read-oath-witness.js";
import { OathProfileSchema } from "../../../src/models/systems/ucpath/oath-signature.js";
import { UcpathReadOathProfile } from "../../../src/models/systems/ucpath/read-oath-profile.js";
import { CRM_ONBOARDING_DISPLAYED_EID, CrmSubjectBindingSchema } from "../../../src/models/ui/crm-onboarding.js";
import type { UcpathStoreDriver } from "../../../src/models/ui/ucpath-driver.js";
import { UCPATH_OATH_DISPLAYED_EID } from "../../../src/models/ui/ucpath-oath-signature.js";
import { OathSignatureInputSchema } from "../../../src/models/workflows/oath-signature/input.js";
import { EidSchema, type Eid } from "../../../src/rules/identity/ids.js";
import type { z } from "zod";
import { OATH_PROFILE, OATH_TARGET, OATH_WITNESS } from "../../support/fixtures/oath-signature.js";
import { createOcrReviewWorld } from "../../support/helpers/backend/ocr-review-world.js";
import { healthyCrmDriver, healthyUcpathDriver, sessionFactoryHarness } from "../../support/helpers/phase1f-executor-harness.js";

const world = createOcrReviewWorld();
afterEach(world.cleanup);

const signers = [OATH_TARGET, { ...OATH_TARGET, emplId: EidSchema.parse("10000002"), expectedName: "Example, Jamie" }];
const conflictingDate = "2026-11-02";
function signerForEid(emplId: Eid) {
  const signer = signers.find(signer => signer.emplId === emplId);
  assert.ok(signer);
  return signer;
}

type Skip = "not-signed" | "no-record";

function previewSessions(conflicts: readonly string[], now: () => string, skip?: Skip) {
  return sessionFactoryHarness({
    servicenow: () => { throw new Error("The signer preview must never open ServiceNow"); },
    crm: () => ({ ...healthyCrmDriver(), async readOathWitness({ emplId }: z.output<typeof CrmReadOathWitness.input>) {
      const signer = signerForEid(emplId);
      return { binding: CrmSubjectBindingSchema.parse(skip === "no-record" && emplId === "10000002"
        ? { state: "absent-query", expectedEid: emplId, queriedEid: emplId }
        : { state: "displayed-record", observationId: CRM_ONBOARDING_DISPLAYED_EID, expectedEid: emplId, observedEid: signer.emplId }),
        output: CrmOathWitnessSchema.parse(skip && emplId === "10000002"
          ? skip === "no-record" ? { state: skip, emplId } : { state: skip, emplId, displayedName: signer.expectedName, employmentDate: "2026-10-01" }
          : { ...OATH_WITNESS, recordId: `fixture-oath-${signer.emplId}`, emplId: signer.emplId, displayedName: signer.expectedName }) };
    } }),
    ucpath: (): UcpathStoreDriver => {
      const base = healthyUcpathDriver();
      let displayedOathEid: Eid | undefined;
      const profile = (emplId: Eid, dates: string[], observation: "persisted" | "staged") => {
        const signer = signerForEid(emplId);
        const snapshot = OathProfileSchema.parse({ ...OATH_PROFILE, emplId: signer.emplId, displayedName: signer.expectedName,
          dates, observation, explicitEmpty: dates.length === 0, observedAt: now() });
        displayedOathEid = snapshot.emplId;
        return snapshot;
      };
      return {
        ...base,
        async searchPersonOrg(input) {
          const matches = signers.filter(signer => input.kind === "by-eid" ? signer.emplId === input.emplId : signer.expectedName === input.name);
          const [signer] = matches;
          assert.equal(matches.length, 1);
          assert.ok(signer);
          const { selection } = await base.searchPersonOrg({ kind: "by-eid", emplId: signer.emplId });
          assert.equal(selection.status, "resolved");
          const selected = { ...selection.selected, name: signer.expectedName };
          return { results: [selected], selection: { ...selection, selected } };
        },
        async read(id) {
          if (id !== UCPATH_OATH_DISPLAYED_EID) return base.read(id);
          assert.ok(displayedOathEid);
          return displayedOathEid;
        },
        async readOathProfile({ emplId }) { return profile(emplId, conflicts.includes(emplId) ? [conflictingDate] : [], "persisted"); },
        async stageOathSignature({ emplId, signatureDate }) {
          assert.ok(!conflicts.includes(emplId), "A conflicting persisted date must stop the preview before staging");
          return profile(emplId, [signatureDate], "staged");
        },
        async saveOathSignature() { throw new Error("The signer preview must never save an Oath Signature"); },
      };
    },
  });
}

async function release(conflicts: readonly string[] = [], skip?: Skip) {
  let now: () => string = () => OATH_PROFILE.observedAt;
  const sessions = previewSessions(conflicts, () => now(), skip);
  const f = await world.fixture({ parent: workflowModuleOf("oath-upload"), member: workflowModuleOf("oath-signature"),
    formType: "oath", release: true, record: true, operatorEvidence: true, dryRun: true, sessions,
    pageCount: signers.length, lookupNames: signers.map(signer => signer.expectedName),
    onHarness: h => { now = () => h.authority.clock.now().toISOString(); } });
  for (const [index, { emplId }] of signers.entries()) {
    const command = f.command("correct-ocr-record", index + 1, index);
    const response = f.canonical.kernel.execute({ ...command, payload: { ...command.payload, assertedEid: emplId } });
    assert.equal(response.state, "applied", JSON.stringify(response));
  }
  const approval = f.canonical.kernel.execute(f.approval());
  assert.equal(approval.state, "applied", JSON.stringify(approval));
  const id = f.parentRun.envelope.runId;
  const authority = f.database.authority;
  const members = () => authority.runs.listChildren(id).filter(run => run.envelope.workflow === "oath-signature");
  return { ...f, id, authority, members, sessions, signal: new AbortController().signal };
}

type Fixture = Awaited<ReturnType<typeof release>>;

async function dispatchSigners(f: Fixture) {
  const ocr = await f.canonical.step(f.parentRun, f.signal);
  expect(ocr.run.envelope.runId).toBe(f.run.envelope.runId);
  expect(ocr.outcome.state).toBe("done");
  const dispatch = await f.canonical.step(f.parentRun, f.signal);
  expect(dispatch.run.envelope.runId).toBe(f.id);
  expect(dispatch.outcome.state).toBe("yielded-delegation");
  expect(f.authority.dependencies.wait(f.id, f.root.descriptor)?.nodeId).toBe("members");
  expect(f.members()).toHaveLength(signers.length);
}

async function settleSignersAndParent(f: Fixture) {
  const pending = new Set(f.members().filter(run => run.lifecycle.state !== "terminal").map(run => run.envelope.runId));
  while (pending.size > 0) {
    for (const id of pending) {
      const lifecycle = f.authority.runs.get(id)?.lifecycle;
      assert.ok(lifecycle?.state === "queued", JSON.stringify(lifecycle));
      assert.ok(lifecycle.notBefore === undefined || Date.parse(lifecycle.notBefore) <= f.clock.nowMs(),
        `Unexpected delayed signer claim: ${lifecycle.notBefore ?? "none"}`);
    }
    const { run, outcome } = await f.canonical.step(f.parentRun, f.signal);
    const id = run.envelope.runId;
    assert.ok(pending.delete(id), "The worker must claim an outstanding signer");
    assert.ok(outcome.state === "done" || outcome.state === "failed", JSON.stringify(outcome));
    expect(f.authority.runs.get(id)?.lifecycle).toMatchObject({ state: "terminal", outcome: outcome.state });
  }
  const { run, outcome } = await f.canonical.step(f.parentRun, f.signal);
  expect(run.envelope.runId).toBe(f.id);
  assert.ok(outcome.state === "done" || outcome.state === "failed", JSON.stringify(outcome));
  expect(f.authority.runs.get(f.id)?.lifecycle).toMatchObject({ state: "terminal", outcome: outcome.state });
}

function signerOutcomes(f: Fixture) {
  return f.members().map(run => {
    assert.equal(run.lifecycle.state, "terminal");
    const input = OathSignatureInputSchema.parse(run.input.parsed.value);
    const { emplId, expectedName, signatureDate } = signerForEid(input.emplId);
    expect(input).toMatchObject({ source: { kind: "approved-ocr" }, expectedName });
    const result = f.authority.runResults.get(run.envelope.runId);
    assert.ok(result);
    const preview = readRunPreviewResult(result);
    const steps = preview?.steps.filter(step => step.nodeId === "signature-save") ?? [];
    if (run.lifecycle.outcome === "done") {
      expect(preview).toMatchObject({ kind: "dry-run-preview", externalCommit: "none", coverage: { state: "full" } });
      expect(steps).toMatchObject([{ state: "transaction-preview", samples: [], preview: {
        nodeId: "signature-save", probe: { state: "absent", evidence: { source: UCPATH_OATH_DISPLAYED_EID } },
        outcome: { state: "would-prepare", subject: { state: "match" }, prepare: {
          value: { profile: { emplId, displayedName: expectedName, dates: [signatureDate], observation: "staged" } },
        } },
      } }]);
    } else {
      expect(preview).toBeUndefined();
    }
    return [emplId, run.lifecycle.outcome, steps.length === 1] as const;
  }).sort(([left], [right]) => left.localeCompare(right));
}

function expectConflicts(f: Fixture, conflicts: readonly string[]) {
  for (const run of f.members()) {
    const { emplId } = OathSignatureInputSchema.parse(run.input.parsed.value);
    const { runId, workflow, itemId, attempt } = run.envelope;
    const failures = f.authority.failures.listByRun(runId);
    if (conflicts.includes(emplId)) {
      expect(failures).toMatchObject([{ nodeId: "signature-profile", taskId: UcpathReadOathProfile.id, code: "OATH_DATE_CONFLICT", transient: false }]);
      expect(f.authority.runCheckpoints.listByAttempt(workflow, itemId, "signature-profile", attempt)).toEqual([]);
      expect(f.authority.runCheckpoints.listByAttempt(workflow, itemId, "signature-save", attempt)).toEqual([]);
    } else {
      expect(failures).toEqual([]);
    }
  }
}

function expectNoWrites(f: Fixture) {
  expect(f.sessions.opens("servicenow")).toBe(0);
  for (const run of [f.parentRun, ...f.members()]) expect(f.authority.writeIntents.listByRun(run.envelope.runId)).toEqual([]);
}

function expectStopped(f: Fixture, code: string, nodeId: string) {
  const run = f.authority.runs.get(f.id);
  assert.ok(run?.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed");
  const failures = f.authority.failures.listByRun(f.id);
  expect(failures).toMatchObject([{ failureId: run.lifecycle.failureId, code, nodeId }]);
  const [failure] = failures;
  assert.ok(failure);
  const result = f.authority.runResults.get(f.id);
  assert.ok(result);
  expect(terminalEvidenceResult(result)).toMatchObject({ kind: "failed-evidence",
    authorization: { runId: f.id, failureId: failure.failureId }, failureDigest: deriveTerminalFailureDigest(failure) });
  expect(readRunPreviewResult(result)).toBeUndefined();
  const { workflow, itemId, attempt } = run.envelope;
  expect(f.authority.runCheckpoints.listByAttempt(workflow, itemId, "read-attachment", attempt)).toEqual([]);
  expect(f.authority.runCheckpoints.listByAttempt(workflow, itemId, "submit-inquiry", attempt)).toEqual([]);
  expectNoWrites(f);
}

it("fails a two-signer preview when one signer conflicts", async () => {
  const conflicts = ["10000002"];
  const f = await release(conflicts);
  await dispatchSigners(f);
  await settleSignersAndParent(f);
  expect(signerOutcomes(f)).toEqual([["10000001", "done", true], ["10000002", "failed", false]]);
  expectConflicts(f, conflicts);
  expectStopped(f, "DELEGATION_OUTCOME_POLICY_UNSATISFIED", "members");
});

it("finishes a two-signer preview when both signers preview successfully", async () => {
  const f = await release();
  await dispatchSigners(f);
  await settleSignersAndParent(f);
  expect(signerOutcomes(f)).toEqual([["10000001", "done", true], ["10000002", "done", true]]);
  expect(f.authority.runs.get(f.id)?.lifecycle).toMatchObject({ state: "terminal", outcome: "done" });
  const preview = RunDelegatedDryRunPreviewResultSchema.parse(f.authority.runResults.get(f.id)?.result.value);
  expect(preview.steps).toContainEqual({ nodeId: "members", state: "delegation-preview" });
  expect(preview.steps).toContainEqual({ nodeId: "submit-inquiry", state: "unavailable", reason: "requires-unsubmitted-output" });
  expectNoWrites(f);
});

it("stops a two-signer dry run when both signers fail", async () => {
  const conflicts = signers.map(signer => signer.emplId);
  const f = await release(conflicts);
  await dispatchSigners(f);
  await settleSignersAndParent(f);
  expect(signerOutcomes(f)).toEqual([["10000001", "failed", false], ["10000002", "failed", false]]);
  expectConflicts(f, conflicts);
  expectStopped(f, "OATH_SIGNERS_UNVERIFIED", "read-signers");
});

it("fails a two-signer preview when one signer is cancelled after dispatch", async () => {
  const f = await release();
  await dispatchSigners(f);
  const cancelled = f.members().find(run => OathSignatureInputSchema.parse(run.input.parsed.value).emplId === "10000002");
  assert.ok(cancelled);
  const response = f.canonical.kernel.execute({ commandId: randomUUID(), family: "run", type: "cancel", source: "dashboard",
    requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(),
    target: { runId: cancelled.envelope.runId, expectedVersion: cancelled.version } });
  assert.equal(response.state, "applied", JSON.stringify(response));
  await settleSignersAndParent(f);
  expect(signerOutcomes(f)).toEqual([["10000001", "done", true], ["10000002", "cancelled", false]]);
  expectStopped(f, "DELEGATION_OUTCOME_POLICY_UNSATISFIED", "members");
});

it.each([
  ["not-signed", "Oath not signed in CRM"],
  ["no-record", "No CRM record"],
] as const)("shows the skipped signer in Queue and Logs for %s", async (skip, skipReason) => {
  const f = await release([], skip);
  await dispatchSigners(f);
  await settleSignersAndParent(f);
  expectStopped(f, "DELEGATION_OUTCOME_POLICY_UNSATISFIED", "members");
  const parent = f.authority.runs.get(f.id);
  assert.ok(parent);
  const rows = readQueueRecordMembers({ repositories: f.authority, reader: f.canonical.lifecycle }, parent, f.authority.runs.listChildren(f.id), f.resolve);
  expect(rows?.members).toMatchObject([{ statusLabel: "Previewed" }, { statusLabel: "Skipped", skipReason }]);
  assert.ok(rows);
  const child = f.authority.runs.get(rows.members[1].target.runId);
  assert.ok(child);
  expect(OathSignatureInputSchema.parse(child.input.parsed.value).emplId).toBe("10000002");
  const logs = dryRunPreviewForLogs({ canonical: { database: f.database, descriptors: { resolve: f.resolve } },
    authority: { getRun: id => f.authority.runs.get(id) } }, child, undefined);
  assert.ok(logs?.state === "available");
  expect(logs.stages.find(stage => stage.id === "signature-save")).toMatchObject({ state: "skipped", detail: skipReason });
  expect(logs.stages.map(stage => stage.detail).join(" ")).not.toMatch(/condition-false|branch-not-selected/u);
});
