import { createOathSignatureWorld, oathCompiled } from "../../support/helpers/backend/oath-signature-world.js";
import { composeQueueSummaries } from "../../../src/backend/app/composition/dashboard/queue-summaries.js";
import { createOperatorProjection, createOperatorRunDetail } from "../../../src/backend/app/composition/dashboard/operator.js";
import { buildRunDetail, buildRunSection } from "../../../src/backend/runs/queries/run-detail.js";
import { createTransactionHistory } from "../../../src/backend/storage/sqlite/transaction-history.js";
import { authenticateDelegationGroup, newDelegationAuthenticationMemo } from "../../../src/backend/storage/sqlite/delegation-authority.js";
import { RunRecordSchema } from "../../../src/models/run/record.js";
import { DependencyRecordSchema } from "../../../src/rules/workflow/dependencies.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DryRunPreviewRegion } from "../../../src/dashboard/surfaces/run-detail/logs/full-dry-run-preview.js";
import { GroupMemberList } from "../../../src/dashboard/surfaces/queue/queue-members.js";
import { queueMemberRollup } from "../../../src/dashboard/surfaces/queue/queue-members-model.js";
import { soloMember } from "../../../src/dashboard/surfaces/queue/queue-members-fold-model.js";
import { QueueSurfaceWireSchema } from "../../../src/models/dashboard/projection.js";
import { queueStoryRow, QUEUE_STORY_NOW } from "../../support/fixtures/dashboard/queue-row-story-surfaces.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { editOpenStore, editStoredProof } from "../../support/helpers/backend/stored-proof-edit.js";
import { QueueRow } from "../../../src/dashboard/surfaces/queue/queue-row.js";
import { WORKFLOW_RECORDS } from "../../../src/backend/app/registries/workflow-descriptors.js";
import { readQueueRecordMembers, readQueueRecordPresentation } from "../../../src/backend/runs/queries/ocr-record-members.js";
import { dryRunPreviewForLogs } from "../../../src/backend/runs/queries/run-logs-dry-run.js";
import { workflowModuleOf } from "../../../src/backend/app/registries/workflow-registry.js";
import { deriveTerminalFailureDigest, readRunPreviewResult, RunDelegatedDryRunPreviewResultSchema, terminalEvidenceResult } from "../../../src/models/run/result.js";
import { CrmOathWitnessSchema, type CrmReadOathWitness } from "../../../src/models/systems/crm/read-oath-witness.js";
import { OathProfileSchema } from "../../../src/models/systems/ucpath/oath-signature.js";
import { UcpathReadOathProfile } from "../../../src/models/systems/ucpath/read-oath-profile.js";
import { CRM_ONBOARDING_DISPLAYED_EID, CrmSubjectBindingSchema } from "../../../src/models/ui/crm-onboarding.js";
import type { UcpathStoreDriver } from "../../../src/models/ui/ucpath-driver.js";
import { UCPATH_OATH_DISPLAYED_EID } from "../../../src/models/ui/ucpath-oath-signature.js";
import { signatureBranch } from "../../../src/models/workflows/oath-signature/result.js";
import { OathSignatureInputSchema } from "../../../src/models/workflows/oath-signature/input.js";
import { FingerprintSchema, EidSchema, PositiveIntSchema, type Eid } from "../../../src/rules/identity/ids.js";
import type { z } from "zod";
import { OATH_PROFILE, OATH_TARGET, OATH_WITNESS } from "../../support/fixtures/oath-signature.js";
import { createOcrReviewWorld } from "../../support/helpers/backend/ocr-review-world.js";
import { healthyCrmDriver, healthyUcpathDriver, sessionFactoryHarness } from "../../support/helpers/phase1f-executor-harness.js";

const standalone = createOathSignatureWorld();
afterEach(standalone.cleanup);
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

function previewSessions(conflicts: readonly string[], now: () => string, skip?: Skip, all = false) {
  return sessionFactoryHarness({
    servicenow: () => { throw new Error("The signer preview must never open ServiceNow"); },
    crm: () => ({ ...healthyCrmDriver(), async readOathWitness({ emplId }: z.output<typeof CrmReadOathWitness.input>) {
      const signer = signerForEid(emplId);
      return { binding: CrmSubjectBindingSchema.parse(skip === "no-record" && (all || emplId === "10000002")
        ? { state: "absent-query", expectedEid: emplId, queriedEid: emplId }
        : { state: "displayed-record", observationId: CRM_ONBOARDING_DISPLAYED_EID, expectedEid: emplId, observedEid: signer.emplId }),
        output: CrmOathWitnessSchema.parse(skip && (all || emplId === "10000002")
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

async function release(conflicts: readonly string[] = [], skip?: Skip, count = 2, all = false) {
  let now: () => string = () => OATH_PROFILE.observedAt;
  const sessions = previewSessions(conflicts, () => now(), skip, all);
  const selected = signers.slice(0, count);
  const f = await world.fixture({ parent: workflowModuleOf("oath-upload"), member: workflowModuleOf("oath-signature"),
    formType: "oath", release: true, record: true, operatorEvidence: true, dryRun: true, sessions,
    pageCount: count, lookupNames: selected.map(signer => signer.expectedName),
    onHarness: h => { now = () => h.authority.clock.now().toISOString(); } });
  for (const [index, { emplId }] of selected.entries()) {
    const command = f.command("correct-ocr-record", index + 1, index);
    const response = f.canonical.kernel.execute({ ...command, payload: { ...command.payload, assertedEid: emplId } });
    assert.equal(response.state, "applied", JSON.stringify(response));
  }
  const approval = f.canonical.kernel.execute(f.approval());
  assert.equal(approval.state, "applied", JSON.stringify(approval));
  const id = f.parentRun.envelope.runId;
  const authority = f.database.authority;
  const members = () => authority.runs.listChildren(id).filter(run => run.envelope.workflow === "oath-signature");
  return { ...f, id, authority, members, count, sessions, signal: new AbortController().signal };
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
  expect(f.members()).toHaveLength(f.count);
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

function previewScreen(f: Fixture, repositories = f.authority) {
  const parent = f.authority.runs.get(f.id);
  assert.ok(parent);
  const rows = readQueueRecordMembers({ repositories, reader: f.canonical.lifecycle }, parent, f.authority.runs.listChildren(f.id), f.resolve);
  assert.ok(rows);
  const surface = QueueSurfaceWireSchema.parse({ ...queueStoryRow("done", 71), surfaceKind: "operation", panelKind: "group",
    keepGroup: f.resolve(parent.envelope.workflow)?.presentation?.keepGroup, recordMembers: rows,
    memberRunIds: f.members().map(run => run.envelope.runId),
    memberRollup: { total: f.count, terminal: f.count, failed: 0 }, memberPreview: { state: "present", value: "Signers" } });
  assert.ok(surface.surfaceKind === "operation");
  expect(soloMember(surface, [])).toBeUndefined();
  const queue = renderToStaticMarkup(createElement(GroupMemberList, {
    surface, group: { key: "group", fold: "all" }, members: [], workflowLabelOf: () => "Oath Signature",
    state: { nowIso: QUEUE_STORY_NOW, openWells: new Set<string>() }, handlers: { onSelect: () => undefined },
  }));
  return { queue, rows, surface, rollup: queueMemberRollup(surface, []) };
}

it.each([
  ["not-signed", "Oath not signed in CRM", 2, false],
  ["no-record", "No CRM record", 2, false],
  ["not-signed", "Oath not signed in CRM", 2, true],
  ["no-record", "No CRM record", 1, true],
] as const)("shows %s (%s) in Queue and Logs for %i signers, all skipped %s", async (skip, skipReason, count, all) => {
  const f = await release([], skip, count, all);
  await dispatchSigners(f);
  await settleSignersAndParent(f);
  expect(f.authority.runs.get(f.id)?.lifecycle).toMatchObject({ state: "terminal", outcome: "done" });
  const preview = RunDelegatedDryRunPreviewResultSchema.parse(f.authority.runResults.get(f.id)?.result.value);
  expect(preview.steps).toContainEqual({ nodeId: "submit-inquiry", state: "unavailable", reason: "requires-unsubmitted-output" });
  expectNoWrites(f);
  const { rows, queue, rollup } = previewScreen(f);
  expect(rollup).toMatchObject({ total: count, skipped: all ? count : 1, failed: 0 });
  expect(queue).toContain(skipReason);
  expect(queue).toContain(">Skipped<");
  if (!all) expect(queue).toContain(">Previewed<");
  for (const [index, row] of rows.members.entries()) {
    const child = f.authority.runs.get(row.target.runId);
    assert.ok(child);
    expect(OathSignatureInputSchema.parse(child.input.parsed.value).emplId).toBe(signers[index]?.emplId);
    const logs = dryRunPreviewForLogs({ canonical: { database: f.database, descriptors: { resolve: f.resolve } },
      authority: { getRun: id => f.authority.runs.get(id) } }, child, undefined);
    assert.ok(logs?.state === "available");
    const card = renderToStaticMarkup(createElement(DryRunPreviewRegion, { preview: logs }));
    expect(card).not.toMatch(/condition-false|branch-not-selected|1000000[12]|Jamie|Example/u);
    if (all || index === 1) {
      expect(row).toMatchObject({ statusLabel: "Skipped", skipReason, previewState: "skipped" });
      expect(logs.stages.find(stage => stage.id === "signature-save")).toMatchObject({ state: "skipped", detail: skipReason });
      expect(card).toContain(skipReason);
    } else {
      expect(row).toMatchObject({ statusLabel: "Previewed", previewState: "previewed" });
      expect(card).toContain("Proposed oath date");
      expect(card).toContain(OATH_TARGET.signatureDate);
    }
  }
});

it("isolates damaged, missing, obsolete and superseded signer evidence from a healthy preview", async () => {
  const f = await release([], "no-record");
  await dispatchSigners(f);
  await settleSignersAndParent(f);
  const skipped = previewScreen(f).rows.members[1];
  const result = f.authority.runResults.get(skipped.target.runId);
  assert.ok(result);
  const preview = readRunPreviewResult(result);
  assert.ok(preview?.kind === "dry-run-preview");
  expect(signatureBranch(preview, result)).toBeDefined();
  expect(signatureBranch(preview, { ...result, dependencies: result.dependencies.filter(entry => entry.nodeId !== "skipped-signature") })).toBeUndefined();
  const steps = preview.steps.map(step => step.nodeId === "signature-save" ? { ...step, state: "not-run" as const, reason: "step-omitted" as const } : step);
  expect(signatureBranch({ ...preview, steps }, result)).toBeUndefined();
  const checks = f.authority.runCheckpoints;
  const changed = (fault: string) => ({ ...f.authority, runCheckpoints: { ...checks, get(key: Parameters<typeof checks.get>[0]) {
    const original = checks.get(key);
    if (key.nodeId !== "signature-plan" || original === undefined) return original;
    if (fault === "storage") throw new Error("database unavailable");
    if (fault === "damaged") throw new SyntaxError("invalid row");
    if (fault === "missing") return undefined;
    if (fault === "wrong-attempt") return { ...original, attempt: PositiveIntSchema.parse(original.attempt + 1) };
    if (fault === "superseded") return { ...original, claimGeneration: PositiveIntSchema.parse(original.claimGeneration + 1) };
    return { ...original, output: { ...original.output, value: "obsolete" } };
  } } });
  for (const fault of ["damaged", "missing", "obsolete", "superseded", "wrong-attempt"]) {
    const authority = changed(fault);
    const { queue, rollup, rows } = previewScreen(f, authority);
    const child = authority.runs.get(rows.members[1].target.runId);
    assert.ok(child);
    const logs = dryRunPreviewForLogs({ canonical: { database: { authority, withAuthorityReadSnapshot: read => f.database.withAuthorityReadSnapshot(read) },
      descriptors: { resolve: f.resolve } }, authority: { getRun: id => authority.runs.get(id) } }, child, undefined);
    assert.ok(logs?.state === "available");
    expect(logs.stages.find(stage => stage.id === "signature-save")).toMatchObject({ state: "unavailable", detail: "Save preview unavailable" });
    expect(queue).toContain("Save preview unavailable");
    expect(queue).toContain(">Previewed<");
    expect(rollup.skipped).toBe(0);
    expect(rollup.unavailable).toBe(1);
  }
  expect(() => previewScreen(f, changed("storage"))).toThrow("database unavailable");
});

function servedProjection(f: Fixture) {
  const { database, clock, resolve } = f;
  const stateRoot = f.harness.authority.stateRoot;
  const reader = f.canonical.lifecycle;
  const descriptors = { resolve };
  const servedReader = { read: reader.read.bind(reader), list: reader.list.bind(reader), withRunTreeSnapshot: reader.withRunTreeSnapshot.bind(reader),
    summaries: { ...composeQueueSummaries(database), activity: () => { throw new Error("Unexpected Activity read"); } } };
  const projection = createOperatorProjection({ database, stateRoot, clock, reader: servedReader, descriptors, appVersion: "0.1.0",
    descriptorSetHash: FingerprintSchema.parse("a".repeat(64)), ledger: createTransactionHistory(f.authority) });
  projection.ingestFromTimeline();
  expect(projection.health().state).toBe("live");
  const deps = createOperatorRunDetail({ database, stateRoot, projection, runReader: reader, canonical: { database, reader, descriptors } });
  return { deps, read: () => database.withAuthorityReadSnapshot(() => projection.buildDashboardDayWire(clock.todayLocal())) };
}

function servedDay(f: Fixture, target: string, unrelated: string) {
  const { database } = f;
  const { deps, read } = servedProjection(f);
  const day = read();
  const row = (id: string) => day.queueSurfaces.find(entry => entry.runId === id);
  const parent = row(f.id);
  assert.ok(parent?.surfaceKind === "operation");
  expect(row(unrelated)?.runId).toBe(unrelated);
  const members = parent.recordMembers?.members;
  expect(members).toHaveLength(f.count);
  expect(members?.find(member => member.target.runId === target)).toMatchObject({ previewState: "unavailable" });
  if (f.count === 2) expect(members?.find(member => member.target.runId !== target)).toMatchObject({ previewState: "previewed" });
  for (const child of f.members()) {
    const id = child.envelope.runId;
    const logs = database.withAuthorityReadSnapshot(() => buildRunSection(deps, id, "logs"));
    expect(logs).toMatchObject({ section: "logs", payload: { runId: id, dryRunPreview: id === target
      ? { state: "unavailable", reason: "save-preview-unavailable" } : { state: "available" } } });
  }
  for (const id of [f.id, f.run.envelope.runId]) {
    const surface = row(id);
    assert.ok(surface?.surfaceKind === "operation");
    expect(surface.availableSections).toContain("review");
    expect(database.withAuthorityReadSnapshot(() => buildRunDetail(deps, id)).ocrRecordCount).toBe(f.count);
    expect(database.withAuthorityReadSnapshot(() => buildRunSection(deps, id, "logs")).section).toBe("logs");
    expect(database.withAuthorityReadSnapshot(() => buildRunSection(deps, id, "review")).section).toBe("review");
  }
}

it.each([["damaged", 2], ["missing", 2], ["missing", 1]] as const)(
  "isolates a %s stored signer result across Queue, Records and Logs for %i signers", async (fault, count) => {
    const f = await release([], undefined, count);
    await dispatchSigners(f);
    await settleSignersAndParent(f);
    const parent = f.authority.runs.get(f.id);
    assert.ok(parent);
    const unrelated = f.canonical.start(workflowModuleOf("oath-signature").descriptor, { emplId: "10000003" }, { dryRun: true });
    const target = previewScreen(f).rows.members.at(-1)?.target.runId;
    assert.ok(target);
    editOpenStore(DatabaseSync, f.harness.authority, raw => {
      if (fault === "missing") editStoredProof(raw, "run_results_owner_delete", "DELETE FROM run_results WHERE run_id=?", [target]);
      else editStoredProof(raw, "run_results_immutable", "UPDATE run_results SET payload_json='{}' WHERE run_id=?", [target]);
    });
    servedDay(f, target, unrelated.envelope.runId);
    const strict = () => expect(() => f.authority.dependencies.groups(f.id))
      .toThrow(fault === "damaged" ? "run-result-payload-invalid" : "delegation-child-terminal-evidence-unavailable");
    f.database.withAuthorityReadSnapshot(() => {
      strict();
      expect(previewScreen(f).rows.members.at(-1)).toMatchObject({ previewState: "unavailable" });
      strict();
    });
    const children = f.authority.runs.listChildren(f.id);
    f.database.withAuthorityReadSnapshot(() => {
      const { rows, surface, queue } = previewScreen(f);
      expect(f.authority.dependencies.parents(children.map(child => child.envelope)).get(target)?.runId).toBe(f.id);
      const records = readQueueRecordPresentation({ repositories: f.authority, reader: f.canonical.lifecycle }, parent, children, WORKFLOW_RECORDS);
      expect(records?.presentation.members).toEqual(rows.members);
      expect(rows.members).toHaveLength(count);
      expect(queue).toContain("Save preview unavailable");
      const card = renderToStaticMarkup(createElement(QueueRow, { surface, state: { nowIso: QUEUE_STORY_NOW, openWells: new Set<string>() },
        handlers: { onSelect: () => undefined }, workflowLabelOf: () => "Oath Upload" }));
      expect(card.replace(/<[^>]+>/gu, "")).toContain(count === 2 ? "1 of 2 done · 1 unavailable" : "0 of 1 done · 1 unavailable");
      for (const member of rows.members) {
        const child = f.authority.runs.get(member.target.runId);
        assert.ok(child);
        const logs = dryRunPreviewForLogs({ canonical: { database: f.database, descriptors: { resolve: f.resolve } },
          authority: { getRun: id => f.authority.runs.get(id) } }, child, undefined);
        assert.ok(logs);
        const markup = renderToStaticMarkup(createElement(DryRunPreviewRegion, { preview: logs }));
        if (member.target.runId === target) {
          expect(member).toMatchObject({ statusLabel: "Save preview unavailable", previewState: "unavailable" });
          expect(markup).toContain("Save preview unavailable");
        } else {
          expect(member).toMatchObject({ statusLabel: "Previewed", previewState: "previewed" });
          expect(markup).toContain("Proposed oath date");
        }
      }
      strict();
      expect(f.authority.runs.get(f.id)?.lifecycle).toMatchObject({ state: "terminal", outcome: "done" });
    });
  });

it("freezes the upload and signer presentation facts at definition and compilation", () => {
  for (const id of ["oath-upload", "oath-signature"]) {
    const workflow = workflowModuleOf(id);
    expect(Object.isFrozen(workflow.definition.presentation)).toBe(true);
    expect(Object.isFrozen(workflow.descriptor.presentation)).toBe(true);
  }
});

it("propagates damaged standalone Oath Signature results in Logs", async () => {
  const { run, database, profile, intents } = await standalone.run({ dryRun: true });
  expect(intents).toEqual([]);
  assert.ok(run?.lifecycle.state === "terminal" && run.lifecycle.outcome === "done");
  assert.equal(run.envelope.parent, undefined);
  const descriptors = { resolve: (id: string) => id === oathCompiled.descriptor.id ? oathCompiled.descriptor : undefined };
  const logs = () => dryRunPreviewForLogs({ canonical: { database, descriptors },
    authority: { getRun: id => database.authority.runs.get(id) } }, run, undefined);
  const preview = logs();
  assert.ok(preview?.state === "available");
  expect(preview.stages.find(stage => stage.id === "signature-save")?.proposedDate)
    .toEqual({ label: "Proposed oath date", value: OATH_TARGET.signatureDate });
  editOpenStore(DatabaseSync, { database, profile }, raw => {
    editStoredProof(raw, "run_results_immutable", "UPDATE run_results SET payload_json='{}' WHERE run_id=?", [run.envelope.runId]);
  });
  expect(logs).toThrow("run-result-payload-invalid");
});

it("refuses a missing refreshed result when the completion expectedVersion was lowered", async () => {
  const f = await release([], undefined, 1);
  await dispatchSigners(f);
  await settleSignersAndParent(f);
  const [child] = f.members();
  assert.ok(child?.completion?.kind === "done");
  const dependency = f.authority.dependencies.listByParentRun(f.id).find(entry => entry.childRunId === child.envelope.runId);
  assert.ok(dependency);
  const commandId = randomUUID();
  const changed = RunRecordSchema.parse({ ...child, completion: { ...child.completion, expectedVersion: child.completion.expectedVersion - 1 },
    delegationRefresh: { commandId, nodeId: "members", phase: "settled", retryCommandIds: [randomUUID()] } });
  const appliedVersion = child.completion.expectedVersion + 1;
  const refreshed = DependencyRecordSchema.parse({ ...dependency, settlement: { commandId, appliedVersion } });
  const manifest = f.authority.delegationManifests.get(dependency.manifestId);
  assert.ok(manifest?.edgeId === "approved-records");
  const { runs, dependencies, runResults } = f.authority;
  const repositories: typeof f.authority = {
    ...f.authority,
    runs: { ...runs, get: id => id === child.envelope.runId ? changed : runs.get(id) },
    dependencies: { ...dependencies, get: id => id === dependency.dependencyId ? refreshed : dependencies.get(id) },
    runResults: { ...runResults, getSettlement: (id, version) => id === child.envelope.runId && version === appliedVersion
      ? undefined : runResults.getSettlement(id, version) },
  };
  const memo = newDelegationAuthenticationMemo(true);
  expect(() => authenticateDelegationGroup(repositories, manifest, new Set(), memo)).toThrow("delegation-dependency-settlement-unavailable");
});

it("shares the dry host display proof across a healthy Queue day", async () => {
  const f = await release();
  await dispatchSigners(f);
  await settleSignersAndParent(f);
  const { read } = servedProjection(f);
  const ids = f.members().map(child => child.envelope.runId);
  const get = vi.spyOn(StatementSync.prototype, "get");
  try {
    const day = read();
    expect(day.queueSurfaces.some(row => row.runId === f.id)).toBe(true);
    const reads = get.mock.calls.filter((_, index) => {
      const statement = get.mock.contexts[index];
      return statement instanceof StatementSync && statement.sourceSQL.startsWith("SELECT settlement_version FROM run_results");
    });
    for (const id of ids) expect(reads.filter((parameters: readonly unknown[]) => parameters.includes(id))).toHaveLength(2);
  } finally {
    get.mockRestore();
  }
});
