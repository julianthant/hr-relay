// @vitest-environment jsdom
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { act } from "react";
import { afterEach, it } from "vitest";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { verifyIntakeCommand } from "../../../../src/dashboard/surfaces/intake/intake-command-model.js";
import type { IntakeCommand, IntakeRequest, useIntakeCommands } from "../../../../src/dashboard/surfaces/intake/intake-command-model.js";
import { IntakeCommandResultWireSchema } from "../../../../src/models/dashboard/workbooks.js";
import { headerFingerprint } from "../../../../src/models/intake/mapping.js";
import { IntakeSessionWireSchema, type IntakeSessionWire } from "../../../../src/models/intake/wire.js";
import { CommandResultSchema, IntakeCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { createIntakeAuthority } from "../../../support/fixtures/dashboard/fixture-intake-authority.js";
import { FIXTURE_INTAKE_MANIFEST, FIXTURE_INTAKE_MAPPING } from "../../../support/fixtures/dashboard/fixture-intake.js";
import { FIXTURE_ZONE, applied, capturedExecutor, clientFor, mount, request as intakeRequest, unmountRoot } from "../../../support/helpers/dashboard/intake-command-harness.js";
import { flush, mountIntakeWorkspace, unmountIntakeWorkspace } from "../../../support/helpers/dashboard/intake-workspace.js";

type Authority = Awaited<ReturnType<typeof createIntakeAuthority>>;
type Receipt = Extract<ReturnType<typeof IntakeCommandResultWireSchema.parse>, { state: "recorded" }>;
const authorities: Authority[] = [];
const correction = { type: "correct-intake-row", payload: { sourceRow: 2, field: "emplId", correctedValue: "10456712" } } satisfies IntakeCommand;

afterEach(async () => {
  await unmountRoot();
  await unmountIntakeWorkspace();
  for (const authority of authorities.splice(0)) await authority.close();
});

async function send(authority: Authority, session: IntakeSessionWire, type: string, payload?: unknown) {
  const reply = CommandResultSchema.parse(await (await authority.post(authority.request(session, type, payload))).json());
  assert.equal(reply.state, "applied");
  return authority.intake.read(session.intakeSessionId);
}

async function bind(authority: Authority, session: IntakeSessionWire, targetFieldId: string, column: number) {
  return send(authority, session, "confirm-intake-mapping", {
    targetFieldId, sourceColumnId: session.columns[column].sourceColumnId, headerFingerprint: session.headerFingerprint,
  });
}

async function priorManifest(authority: Authority) {
  let session = (await authority.upload()).session;
  session = await bind(authority, session, "emplId", 0);
  session = await bind(authority, session, "effectiveDate", 1);
  session = await send(authority, session, "exclude-intake-row", { sourceRow: 2, reason: "Synthetic invalid row" });
  session = await send(authority, session, "validate-intake");
  session = await send(authority, session, "enqueue-intake-manifest", { dryRun: false, reviewBinding: session.reviewBinding });
  assert.ok(session.intakeManifestId);
  authority.clock.advanceWall(1_000);
  return session.intakeManifestId;
}

async function receiptAt(authority: Authority, url: string): Promise<Receipt> {
  const receipt = IntakeCommandResultWireSchema.parse(await (await authority.app.request(url)).json());
  assert.ok(receipt.state === "recorded");
  return receipt;
}

function assertReceiptMismatch(session: IntakeSessionWire, receipt: Receipt) {
  const outcome = capturedExecutor()?.retainedAttempts()[0]?.outcome;
  assert.ok(outcome?.kind === "uncertain" && typeof outcome.cause === "object" && outcome.cause !== null && "cause" in outcome.cause);
  assert.deepEqual(outcome.cause.cause, { state: "mismatch", evidence: { session, reply: receipt.result } });
}

it("releases an audited stale comparison to Reload and keeps edits locked through a failed read", async () => {
  const authority = await createIntakeAuthority();
  authorities.push(authority);
  const comparisonManifestId = await priorManifest(authority);
  const firstView = (await authority.upload("Employee ID#,Effective Date,Dept\n10456712,07/01/2026,Housing\n")).session;
  let result: unknown;
  const workspace = await mountIntakeWorkspace(firstView, {
    nowIso: authority.clock.now().toISOString(),
    post: async request => {
      result = await (await authority.post(request)).json();
      throw new Error("lost response");
    },
    read: async (count, url) => {
      if (count === 3) throw new Error("reload failed");
      return authority.app.request(url);
    },
  });
  const latest = await bind(authority, firstView, "emplId", 0);
  const tab = [...workspace.host.querySelectorAll('[role="tab"]')].find(node => node.textContent === "Rerun diff");
  assert.ok(tab instanceof HTMLButtonElement);
  await flush(() => tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 })));
  assert.equal(tab.getAttribute("aria-selected"), "true");
  const label = [...workspace.host.querySelectorAll("label")].find(value => value.textContent === "Earlier import manifest");
  const input = label?.control;
  assert.ok(input instanceof HTMLInputElement);
  await flush(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, comparisonManifestId);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await flush(() => workspace.button("Compare import").click());
  const sent = IntakeCommandRequestSchema.parse(workspace.calls[0]);
  assert.ok(sent.type === "inspect-intake");
  assert.deepEqual(sent.target, { intakeSessionId: firstView.intakeSessionId, expectedVersion: firstView.expectedVersion });
  assert.deepEqual(sent.payload, { comparisonManifestId });
  const reply = CommandResultSchema.parse(result);
  assert.ok(reply.state === "conflict");
  assert.equal(reply.currentVersion, latest.expectedVersion);
  assert.deepEqual(authority.database.authority.commandAudits.findByCommand(sent.commandId)?.versionChanges, []);
  const generation = authority.database.getMeta().authorityGeneration;
  await flush(() => workspace.button("Check what happened").click());
  const [sessionUrl, receiptUrl] = workspace.readUrls;
  assert.equal(receiptUrl, `${sessionUrl}/commands/${sent.commandId}`);
  assert.deepEqual(workspace.readUrls, [sessionUrl, receiptUrl]);
  const receipt = await receiptAt(authority, receiptUrl);
  assert.deepEqual(receipt, { state: "recorded", request: { ...sent, requestedAt: receipt.request.requestedAt }, result: reply, appliedVersion: null });
  assert.equal(workspace.host.textContent?.includes("Check what happened"), false);
  assert.equal(workspace.button("Compare import").disabled, true);
  await flush(() => workspace.button("Reload the session").click());
  assert.equal(workspace.button("Compare import").disabled, true);
  await flush(() => workspace.button("Retry reading the session").click());
  assert.equal(workspace.button("Compare import").disabled, false);
  assert.deepEqual(workspace.readUrls, [sessionUrl, receiptUrl, sessionUrl, sessionUrl]);
  assert.equal(workspace.calls.length, 1);
  assert.equal(workspace.enqueued, 0);
  assert.deepEqual(await authority.intake.read(firstView.intakeSessionId), latest);
  assert.equal(authority.database.getMeta().authorityGeneration, generation);
});

it.each(["replaced fingerprint", "missing selected sheet"] as const)("keeps Check available after an audited header change with a %s", async fault => {
  const authority = await createIntakeAuthority();
  authorities.push(authority);
  const before = await bind(authority, (await authority.upload()).session, "emplId", 0);
  assert.notEqual(before.headerRowIndex, 1);
  assert.equal(before.bindings.length, 1);
  const sent: IntakeRequest[] = [];
  const adopted: IntakeSessionWire[] = [];
  let served: IntakeSessionWire | undefined;
  const client = clientFor(async url => url.includes("/commands/") ? receiptAt(authority, url) : served, async request => {
    sent.push(request);
    assert.equal(CommandResultSchema.parse(await (await authority.post(request)).json()).state, "applied");
    throw new Error("lost response");
  });
  let model!: ReturnType<typeof useIntakeCommands>;
  await mount(client, value => { model = value; }, session => { adopted.push(session); }, { sessionId: before.intakeSessionId });
  await act(async () => model.issue(before, { type: "inspect-intake", payload: { headerRowIndex: 1 } }, "inspect"));
  assert.ok(model.recovery);
  assert.equal(sent.length, 1);
  const saved = await authority.intake.read(before.intakeSessionId);
  const receipt = await receiptAt(authority, `/api/v1/intake/${before.intakeSessionId}/commands/${sent[0].commandId}`);
  assert.deepEqual(receipt.request, { ...sent[0], requestedAt: receipt.request.requestedAt });
  assert.equal(receipt.result.state, "applied");
  assert.equal(receipt.appliedVersion, before.expectedVersion + 1);
  assert.equal(saved.expectedVersion, receipt.appliedVersion);
  assert.equal(saved.headerRowIndex, 1);
  assert.equal(saved.headerFingerprint, headerFingerprint(saved.columns));
  assert.deepEqual(saved.bindings, []);
  const replacement = "0".repeat(64);
  assert.notEqual(replacement, saved.headerFingerprint);
  served = IntakeSessionWireSchema.parse({ ...saved, ...(fault === "replaced fingerprint"
    ? { headerFingerprint: replacement } : { sheets: ["Other synthetic sheet"] }) });
  await act(async () => model.recovery?.retry());
  assert.deepEqual([sent.length, model.busy, adopted], [1, true, []]);
  assert.ok(model.recovery);
  assertReceiptMismatch(served, receipt);

  served = saved;
  await act(async () => model.recovery?.retry());
  assert.deepEqual([sent.length, model.busy, model.recovery, adopted], [1, false, null, [saved]]);
});

it("accepts an audited sheet change only with a coherent unsettled header", async () => {
  const sheet = "Other synthetic sheet";
  const before = { ...FIXTURE_INTAKE_MAPPING, sheets: [...FIXTURE_INTAKE_MAPPING.sheets, sheet] };
  const request = intakeRequest(before, { type: "inspect-intake", payload: { sheet } });
  const next = IntakeSessionWireSchema.parse({ ...before, sheet, expectedVersion: before.expectedVersion + 1,
    headerDiscoveryReason: "no-confident-candidate", headerRowIndex: null, headerFingerprint: null,
    columns: [], rowCount: 0, bindings: [], corrections: [], exclusions: [], suggestions: [] });
  const receipt = IntakeCommandResultWireSchema.parse({ state: "recorded", request, result: applied(request), appliedVersion: next.expectedVersion });
  assert.ok(receipt.state === "recorded");
  const basis = { before, zone: FIXTURE_ZONE, receipt };
  for (const change of [{ headerFingerprint: before.headerFingerprint }, { columns: before.columns }, { rowCount: 1 }, { sheets: [before.sheet] }]) {
    const session = IntakeSessionWireSchema.parse({ ...next, ...change });
    const result = await verifyIntakeCommand(clientFor(() => session), basis, request, receipt.result);
    assert.deepEqual(result, { state: "mismatch", evidence: { session, reply: receipt.result } });
  }
  assert.deepEqual(await verifyIntakeCommand(clientFor(() => next), basis, request, receipt.result),
    { state: "matched", evidence: { session: next, reply: receipt.result } });
});

const proofModes = ["exact", "missing proof", "revision ahead", "wrong evaluation revision", "wrong target", "wrong correction",
  "contradicted current no-op", "existing exact no-op", "contradicted existing no-op"] as const;

function servedReceipt(mode: (typeof proofModes)[number], receipt: Receipt, latest: IntakeSessionWire) {
  assert.ok(receipt.result.state === "applied" && receipt.request.type === "correct-intake-row");
  switch (mode) {
    case "exact": case "contradicted current no-op": case "existing exact no-op": case "contradicted existing no-op": return receipt;
    case "missing proof": return { ...receipt, noOpVersion: undefined };
    case "revision ahead": return { ...receipt, noOpVersion: latest.expectedVersion + 1 };
    case "wrong evaluation revision": return { ...receipt, noOpVersion: receipt.request.target.expectedVersion };
    case "wrong target": return { ...receipt, result: { ...receipt.result,
      affectedTargets: [{ family: "intake", intakeSessionId: latest.reservedManifestId }] } };
    case "wrong correction": return { ...receipt, request: { ...receipt.request, payload: { ...receipt.request.payload, correctedValue: "10998801" } } };
  }
}

it.each(proofModes)("checks a lost identical correction from a stale view with %s", async mode => {
  const authority = await createIntakeAuthority();
  authorities.push(authority);
  const firstView = await bind(authority, (await authority.upload()).session, "emplId", 0);
  const staleView = await authority.intake.read(firstView.intakeSessionId);
  assert.deepEqual(firstView, staleView);
  assert.deepEqual(staleView.corrections, []);
  const corrected = await send(authority, firstView, correction.type, correction.payload);
  assert.equal(corrected.expectedVersion, staleView.expectedVersion + 1);
  assert.equal(corrected.corrections[0]?.correctedValue, correction.payload.correctedValue);
  authority.clock.advanceWall(1_000);
  const latest = await bind(authority, corrected, "effectiveDate", 1);
  assert.equal(latest.expectedVersion, corrected.expectedVersion + 1);
  assert.equal(latest.corrections[0]?.correctedAt, corrected.updatedAt);
  assert.notEqual(latest.updatedAt, corrected.updatedAt);
  assert.ok(latest.reservedManifestId);
  const existingAudit = ["existing exact no-op", "contradicted existing no-op"].includes(mode);
  const submitted = existingAudit ? latest : staleView;
  const contradicted = ["contradicted current no-op", "contradicted existing no-op"].includes(mode);
  const served = contradicted
    ? { ...latest, corrections: latest.corrections.map(row => ({ ...row, correctedValue: "10998801" })) } : latest;
  const sent: IntakeRequest[] = [];
  const reads: string[] = [];
  const client = createDashboardClient({ baseUrl: "http://intake.test", fetchImpl: async (url, init) => {
    if (init?.method === "POST") {
      assert.ok(typeof init.body === "string");
      const request = IntakeCommandRequestSchema.parse(JSON.parse(init.body));
      sent.push(request);
      if (existingAudit) {
        const journal = authority.database.authority;
        journal.commands.insert(request);
        journal.commandAudits.insert({ auditId: randomUUID(), request, result: applied(request),
          completedAt: authority.clock.now().toISOString(), versionChanges: [], affectedDependencyIds: [] });
      } else {
        assert.equal(CommandResultSchema.parse(await (await authority.post(request)).json()).state, "applied");
      }
      throw new Error("lost response");
    }
    reads.push(url);
    if (!url.includes("/commands/")) return contradicted ? Response.json(served) : authority.app.request(url);
    return Response.json(servedReceipt(mode, await receiptAt(authority, url), latest));
  } });
  let model!: ReturnType<typeof useIntakeCommands>;
  const adopted: IntakeSessionWire[] = [];
  await mount(client, value => { model = value; }, session => { adopted.push(session); }, { sessionId: staleView.intakeSessionId });
  await act(async () => model.issue(submitted, correction, "correct"));
  assert.ok(model.recovery);
  assert.equal(sent[0]?.target.expectedVersion, submitted.expectedVersion);
  assert.deepEqual(reads, []);
  assert.deepEqual(await authority.intake.read(staleView.intakeSessionId), latest);
  const generation = authority.database.getMeta().authorityGeneration;
  const sessionUrl = `http://intake.test/api/v1/intake/${staleView.intakeSessionId}`;
  const receiptUrl = `${sessionUrl}/commands/${sent[0].commandId}`;
  await act(async () => model.recovery?.retry());
  const confirmed = ["exact", "existing exact no-op"].includes(mode);
  assert.equal(capturedExecutor()?.retainedAttempts()[0]?.outcome?.kind, confirmed ? "confirmed" : "uncertain");
  assert.equal(model.recovery === null, confirmed);
  assert.equal(model.busy, !confirmed);
  assert.deepEqual(adopted, confirmed ? [latest] : []);
  assert.deepEqual(reads, ["wrong target", "wrong correction"].includes(mode) ? [receiptUrl] : [receiptUrl, sessionUrl]);
  const receipt = await receiptAt(authority, receiptUrl);
  assert.deepEqual(receipt.request, { ...sent[0], requestedAt: receipt.request.requestedAt });
  assert.equal(receipt.appliedVersion, null);
  assert.equal(receipt.noOpVersion, existingAudit ? undefined : latest.expectedVersion);
  if (contradicted) assertReceiptMismatch(served, receipt);
  assert.equal(sent.length, 1);
  assert.equal(authority.database.getMeta().authorityGeneration, generation);
  if (confirmed) authority.restart();
  assert.deepEqual(await receiptAt(authority, receiptUrl), receipt);
});

const advanceModes = ["lost", "delayed", "later edit", "ahead", "at submitted", "missing", "saved and no-op", "fractional", "contradicted current save"] as const;
const invalidCorrectionLayouts = ["missing correction binding", "dangling correction column", "wrong correction canonical field",
  "out-of-range correction row", "unsettled correction layout", "wrong header fingerprint"] as const;
const contradictoryTimestamps = ["prior correction timestamp", "prior session update timestamp"] as const;
type AdvanceMode = (typeof advanceModes)[number] | (typeof invalidCorrectionLayouts)[number] | (typeof contradictoryTimestamps)[number];

function advancedReceipt(mode: AdvanceMode, receipt: Receipt) {
  switch (mode) {
    case "ahead": return { ...receipt, appliedVersion: 5 };
    case "at submitted": return { ...receipt, appliedVersion: 2 };
    case "missing": return { ...receipt, appliedVersion: null };
    case "saved and no-op": return { ...receipt, noOpVersion: 4 };
    case "fractional": return { ...receipt, appliedVersion: 3.5 };
    default: return receipt;
  }
}

function assertAdvancedReceiptOutcome(confirmed: boolean, latest: IntakeSessionWire, receipt: Receipt) {
  const outcome = capturedExecutor()?.retainedAttempts()[0]?.outcome;
  assert.equal(outcome?.kind, confirmed ? "confirmed" : "uncertain");
  if (outcome?.kind === "confirmed") {
    assert.deepEqual(outcome.readback, { session: latest, reply: receipt.result, earlierReceipt: receipt });
  }
}

function contradictedCorrection(mode: AdvanceMode, saved: IntakeSessionWire, prior: IntakeSessionWire): IntakeSessionWire {
  switch (mode) {
    case "prior correction timestamp": return { ...saved, corrections: saved.corrections.map(row => ({ ...row, correctedAt: prior.updatedAt })) };
    case "prior session update timestamp": return { ...saved, updatedAt: prior.updatedAt };
    case "contradicted current save": return { ...saved, corrections: [] };
    case "missing correction binding": return { ...saved, bindings: saved.bindings.filter(binding => binding.targetFieldId !== correction.payload.field) };
    case "dangling correction column": {
      const binding = saved.bindings.find(binding => binding.targetFieldId === correction.payload.field);
      assert.ok(binding);
      const columns = saved.columns.filter(column => column.sourceColumnId !== binding.sourceColumnId);
      assert.equal(columns.length, saved.columns.length - 1);
      return IntakeSessionWireSchema.parse({ ...saved, columns, headerFingerprint: headerFingerprint(columns) });
    }
    case "wrong correction canonical field": {
      const otherTarget = saved.targets.find(target => target.targetFieldId !== correction.payload.field);
      assert.ok(otherTarget);
      return { ...saved, bindings: saved.bindings.map(binding => binding.targetFieldId === correction.payload.field
        ? { ...binding, canonicalFieldId: otherTarget.canonicalFieldId } : binding) };
    }
    case "out-of-range correction row": return { ...saved, rowCount: correction.payload.sourceRow - 1 };
    case "unsettled correction layout": return { ...saved, headerRowIndex: null };
    case "wrong header fingerprint": return IntakeSessionWireSchema.parse({ ...saved, headerFingerprint: "0".repeat(64) });
    default: return saved;
  }
}

async function checkAdvancedCorrection(mode: AdvanceMode) {
  const authority = await createIntakeAuthority();
  authorities.push(authority);
  const firstView = await bind(authority, (await authority.upload()).session, "emplId", 0);
  const staleView = await authority.intake.read(firstView.intakeSessionId);
  assert.deepEqual(staleView, firstView);
  assert.equal(staleView.expectedVersion, 2);
  const mapped = await bind(authority, firstView, "effectiveDate", 1);
  assert.equal(mapped.expectedVersion, 3);
  assert.deepEqual(mapped.corrections, []);
  authority.clock.advanceWall(1_000);
  const sent: IntakeRequest[] = [];
  const reads: string[] = [];
  const replyHeld = Promise.withResolvers<void>();
  const releaseReply = Promise.withResolvers<void>();
  let servedOverride: IntakeSessionWire | undefined;
  const client = createDashboardClient({ baseUrl: "http://intake.test", fetchImpl: async (url, init) => {
    if (init?.method === "POST") {
      assert.ok(typeof init.body === "string");
      const submitted = IntakeCommandRequestSchema.parse(JSON.parse(init.body));
      sent.push(submitted);
      const response = await authority.post(submitted);
      assert.equal(CommandResultSchema.parse(await response.clone().json()).state, "applied");
      if (mode === "delayed") {
        replyHeld.resolve();
        await releaseReply.promise;
        return response;
      }
      throw new Error("lost response");
    }
    reads.push(url);
    if (!url.includes("/commands/")) return servedOverride === undefined ? authority.app.request(url) : Response.json(servedOverride);
    return Response.json(advancedReceipt(mode, await receiptAt(authority, url)));
  } });
  let model!: ReturnType<typeof useIntakeCommands>;
  const adopted: IntakeSessionWire[] = [];
  await mount(client, value => { model = value; }, session => { adopted.push(session); }, { sessionId: staleView.intakeSessionId });
  await act(async () => {
    model.issue(staleView, correction, "correct");
    if (mode === "delayed") await replyHeld.promise;
  });
  const sessionUrl = `http://intake.test/api/v1/intake/${staleView.intakeSessionId}`;
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].target, { intakeSessionId: staleView.intakeSessionId, expectedVersion: 2 });
  const receiptUrl = `${sessionUrl}/commands/${sent[0].commandId}`;
  const receipt = await receiptAt(authority, receiptUrl);
  assert.deepEqual(receipt.request, { ...sent[0], requestedAt: receipt.request.requestedAt });
  assert.deepEqual([receipt.appliedVersion, receipt.noOpVersion], [4, undefined]);
  const audit = authority.database.authority.commandAudits.findByCommand(sent[0].commandId);
  assert.ok(audit);
  assert.deepEqual(audit.versionChanges, [
    { target: { family: "intake", intakeSessionId: staleView.intakeSessionId }, before: 3, after: 4 },
  ]);
  const saved = await authority.intake.read(staleView.intakeSessionId);
  assert.deepEqual(saved.bindings, mapped.bindings);
  assert.equal(saved.expectedVersion, 4);
  assert.equal(saved.corrections[0]?.correctedValue, correction.payload.correctedValue);
  assert.equal(saved.corrections[0]?.correctedAt, saved.updatedAt);
  assert.equal(saved.updatedAt, audit.completedAt);
  assert.notEqual(saved.updatedAt, mapped.updatedAt);
  if (mode === "delayed") {
    assert.deepEqual(reads, []);
    assert.equal(model.busy, true);
    await act(async () => releaseReply.resolve());
    assert.deepEqual(reads, [sessionUrl]);
    assert.equal(model.problem?.kind === "conflict" && model.problem.applied, true);
    assert.equal(model.recovery, null);
    assert.deepEqual(adopted, []);
    return;
  }
  assert.deepEqual(reads, []);
  assert.ok(model.recovery);
  const latest = mode === "later edit"
    ? await send(authority, saved, correction.type, { ...correction.payload, correctedValue: "10998801" }) : saved;
  assert.equal(latest.expectedVersion, mode === "later edit" ? 5 : 4);
  const served = contradictedCorrection(mode, latest, mapped);
  if (served !== latest) servedOverride = served;
  const generation = authority.database.getMeta().authorityGeneration;
  await act(async () => model.recovery?.retry());
  const confirmed = mode === "lost" || mode === "later edit";
  assertAdvancedReceiptOutcome(confirmed, latest, receipt);
  if (servedOverride !== undefined) assertReceiptMismatch(servedOverride, receipt);
  assert.deepEqual([model.recovery === null, model.busy, adopted], [confirmed, !confirmed, confirmed ? [latest] : []]);
  assert.deepEqual(reads, mode === "saved and no-op" || mode === "fractional" ? [receiptUrl] : [receiptUrl, sessionUrl]);
  assert.equal(sent.length, 1);
  assert.deepEqual(await receiptAt(authority, receiptUrl), receipt);
  assert.equal(authority.database.getMeta().authorityGeneration, generation);
}

it.each(advanceModes)("settles a v2 correction applied at v4 after a second view saves v3: %s", checkAdvancedCorrection);
it.each(invalidCorrectionLayouts)("holds a v2 correction with an exact v4 receipt and %s", checkAdvancedCorrection);
it.each(contradictoryTimestamps)("holds an interrupted v2 correction with an exact v4 receipt and %s", checkAdvancedCorrection);

it.each([
  { condition: "no bound field", changes: { bindings: [] } },
  { condition: "a row beyond the layout", changes: { rowCount: correction.payload.sourceRow - 1 } },
  { condition: "an existing correction without a binding", changes: { bindings: [], corrections: [
    { ...correction.payload, correctedAt: FIXTURE_INTAKE_MAPPING.updatedAt },
  ] } },
])("refuses historical correction evidence when the evaluated snapshot has $condition", async ({ changes }) => {
  const before = IntakeSessionWireSchema.parse({ ...FIXTURE_INTAKE_MAPPING, expectedVersion: 2, ...changes });
  const latest = IntakeSessionWireSchema.parse({ ...FIXTURE_INTAKE_MAPPING, expectedVersion: 4,
    corrections: [{ ...correction.payload, correctedAt: before.updatedAt }] });
  const request = intakeRequest(before, correction);
  const version = before.corrections.length === 0 ? { appliedVersion: 3 } : { appliedVersion: null, noOpVersion: 2 };
  const receipt = IntakeCommandResultWireSchema.parse({ state: "recorded", request, result: applied(request), ...version });
  assert.ok(receipt.state === "recorded");
  const result = await verifyIntakeCommand(clientFor(() => latest), { before, zone: FIXTURE_ZONE, receipt }, request, receipt.result);
  assert.deepEqual(result, { state: "mismatch", evidence: { session: latest, reply: receipt.result } });
});

it("refuses a retained correction binding with a missing column and a matching header fingerprint", async () => {
  const latest = IntakeSessionWireSchema.parse({ ...FIXTURE_INTAKE_MAPPING, expectedVersion: 4 });
  const binding = latest.bindings.find(binding => binding.targetFieldId === correction.payload.field);
  assert.ok(binding);
  const columns = latest.columns.filter(column => column.sourceColumnId !== binding.sourceColumnId);
  assert.equal(columns.length, latest.columns.length - 1);
  const before = IntakeSessionWireSchema.parse({ ...latest, expectedVersion: 2, columns, headerFingerprint: headerFingerprint(columns) });
  const request = intakeRequest(before, correction);
  const receipt = IntakeCommandResultWireSchema.parse({ state: "recorded", request, result: applied(request), appliedVersion: 3 });
  assert.ok(receipt.state === "recorded");
  const result = await verifyIntakeCommand(clientFor(() => latest), { before, zone: FIXTURE_ZONE, receipt }, request, receipt.result);
  assert.deepEqual(result, { state: "mismatch", evidence: { session: latest, reply: receipt.result } });
});

it.each(["removed after evaluation", "added after submission"] as const)(
  "accepts an audited correction when its binding was %s", async timing => {
    const authority = await createIntakeAuthority();
    authorities.push(authority);
    const uploaded = (await authority.upload()).session;
    const bound = await bind(authority, uploaded, "emplId", 0);
    const before = timing === "removed after evaluation" ? bound : uploaded;
    const sent: IntakeRequest[] = [];
    const adopted: IntakeSessionWire[] = [];
    let reply: unknown;
    const client = clientFor(async url => (await authority.app.request(url)).json(), async request => {
      sent.push(request);
      reply = await (await authority.post(request)).json();
      throw new Error("lost response");
    });
    let model!: ReturnType<typeof useIntakeCommands>;
    await mount(client, value => { model = value; }, session => { adopted.push(session); }, { sessionId: before.intakeSessionId });
    await act(async () => model.issue(before, correction, "correct"));
    assert.ok(model.recovery);
    assert.equal(sent.length, 1);
    const [original] = sent;
    assert.deepEqual(original, { ...intakeRequest(before, correction), commandId: original.commandId,
      requestedAt: original.requestedAt, source: "dashboard" });
    const appliedReply = CommandResultSchema.parse(reply);
    assert.equal(appliedReply.state, "applied");
    const saved = await authority.intake.read(before.intakeSessionId);
    assert.equal(saved.expectedVersion, bound.expectedVersion + 1);
    assert.equal(saved.corrections[0]?.correctedValue, correction.payload.correctedValue);
    const latest = timing === "removed after evaluation"
      ? await send(authority, saved, "inspect-intake", { headerRowIndex: 1 }) : saved;
    assert.equal(before.bindings.some(binding => binding.targetFieldId === correction.payload.field), timing === "removed after evaluation");
    assert.equal(latest.bindings.some(binding => binding.targetFieldId === correction.payload.field), timing === "added after submission");
    const receipt = await receiptAt(authority, `/api/v1/intake/${before.intakeSessionId}/commands/${original.commandId}`);
    assert.deepEqual(receipt.request, { ...original, requestedAt: receipt.request.requestedAt });
    assert.deepEqual(receipt.result, appliedReply);
    assert.equal(receipt.appliedVersion, saved.expectedVersion);
    await act(async () => model.recovery?.retry());
    assertAdvancedReceiptOutcome(true, latest, receipt);
    assert.deepEqual([sent.length, model.recovery, model.busy, adopted], [1, null, false, [latest]]);
  },
);

it.each(["absent mapping column", "out-of-range exclusion"] as const)("refuses a served-revision receipt with an %s", async mode => {
  const before = FIXTURE_INTAKE_MAPPING;
  const binding = before.bindings[0];
  assert.ok(binding);
  const columns = before.columns.filter(column => column.sourceColumnId !== binding.sourceColumnId);
  const fingerprint = headerFingerprint(columns);
  const command: IntakeCommand = mode === "absent mapping column"
    ? { type: "confirm-intake-mapping", payload: { targetFieldId: binding.targetFieldId, sourceColumnId: binding.sourceColumnId,
      headerFingerprint: fingerprint } }
    : { type: "exclude-intake-row", payload: { sourceRow: before.rowCount + 1, reason: "Synthetic exclusion" } };
  const next = IntakeSessionWireSchema.parse({
    ...before, expectedVersion: before.expectedVersion + 2,
    ...(command.type === "confirm-intake-mapping"
      ? { columns, headerFingerprint: fingerprint }
      : { exclusions: [{ ...command.payload, excludedAt: before.updatedAt }] }),
  });
  const request = intakeRequest(before, command);
  const receipt = IntakeCommandResultWireSchema.parse({ state: "recorded", request, result: applied(request), appliedVersion: next.expectedVersion });
  assert.ok(receipt.state === "recorded");
  const result = await verifyIntakeCommand(clientFor(() => next), { before, zone: FIXTURE_ZONE, receipt }, request, receipt.result);
  assert.deepEqual(result, { state: "mismatch", evidence: { session: next, reply: receipt.result } });
});

it("requires the next applied revision for explicit comparison and enqueue receipts", async () => {
  const before = IntakeSessionWireSchema.parse({ ...FIXTURE_INTAKE_MAPPING, expectedVersion: 2 });
  const latest = IntakeSessionWireSchema.parse({ ...before, expectedVersion: before.expectedVersion + 2 });
  const comparison = intakeRequest(before, { type: "inspect-intake", payload: { comparisonManifestId: FIXTURE_INTAKE_MANIFEST.intakeManifestId } });
  const record = { state: "recorded", request: comparison, result: applied(comparison), appliedVersion: latest.expectedVersion } satisfies Receipt;
  const client = clientFor(() => latest);
  const receipt = IntakeCommandResultWireSchema.parse({ ...record, appliedVersion: before.expectedVersion + 1 });
  assert.ok(receipt.state === "recorded");
  assert.equal((await verifyIntakeCommand(client, { before, zone: FIXTURE_ZONE, receipt }, comparison, receipt.result)).state, "matched");
  assert.throws(() => IntakeCommandResultWireSchema.parse(record), /intake command result version mismatch/u);
  assert.equal((await verifyIntakeCommand(client, { before, zone: FIXTURE_ZONE, receipt: record }, comparison, record.result)).state, "mismatch");
  const enqueue = intakeRequest(before, { type: "enqueue-intake-manifest", payload: { dryRun: true } });
  const queued = { ...record, request: enqueue, result: applied(enqueue, [randomUUID()]) };
  assert.equal(IntakeCommandResultWireSchema.safeParse(queued).success, false);
  assert.equal(IntakeCommandResultWireSchema.safeParse({ ...queued, appliedVersion: before.expectedVersion + 1 }).success, true);
});

it.each(["applied", "already-applied"] as const)("requires exact affected targets for %s Intake receipts", state => {
  const before = FIXTURE_INTAKE_MAPPING;
  const prepare = intakeRequest(before, correction);
  const enqueue = intakeRequest(before, { type: "enqueue-intake-manifest", payload: { dryRun: true } });
  const intake = { family: "intake", intakeSessionId: before.intakeSessionId };
  const foreignIntake = { ...intake, intakeSessionId: randomUUID() };
  const run = { family: "run", runId: randomUUID() };
  const secondRun = { family: "run", runId: randomUUID() };
  const foreignEffect = { family: "application", runtimeGeneration: 1 };
  const cases = [
    { name: "exact preparation target", request: prepare, targets: [intake], valid: true },
    { name: "preparation with an extra run", request: prepare, targets: [intake, run], valid: false },
    { name: "preparation for another Intake", request: prepare, targets: [foreignIntake], valid: false },
    { name: "enqueue with unique runs", request: enqueue, targets: [run, intake, secondRun], valid: true },
    { name: "enqueue without runs", request: enqueue, targets: [intake], valid: false },
    { name: "enqueue without Intake", request: enqueue, targets: [run], valid: false },
    { name: "enqueue with duplicate runs", request: enqueue, targets: [intake, run, secondRun, run], valid: false },
    { name: "enqueue with duplicate Intake", request: enqueue, targets: [intake, run, intake], valid: false },
    { name: "enqueue for another Intake", request: enqueue, targets: [foreignIntake, run], valid: false },
    { name: "enqueue with a foreign effect", request: enqueue, targets: [intake, run, foreignEffect], valid: false },
  ];
  for (const { name, request, targets, valid } of cases) {
    const result = CommandResultSchema.parse({ state, commandId: request.commandId, affectedTargets: targets });
    const receipt = { state: "recorded", request, result, appliedVersion: before.expectedVersion + 1 };
    assert.equal(IntakeCommandResultWireSchema.safeParse(receipt).success, valid, name);
  }
});

type LockedCheck = "earlier advance from a no-op" | "audited no-op with changed timestamp" | "unaudited no-op with changed timestamp";

async function assertCorrectionStaysLocked(mode: LockedCheck): Promise<void> {
  const before = IntakeSessionWireSchema.parse({ ...FIXTURE_INTAKE_MAPPING, expectedVersion: 2,
    corrections: [{ ...correction.payload, correctedAt: "2026-08-03T17:10:00.000Z" }] });
  const advanced = mode === "earlier advance from a no-op";
  const latest = IntakeSessionWireSchema.parse({ ...before, expectedVersion: advanced ? 4 : 2,
    corrections: [{ ...correction.payload, correctedAt: "2026-08-03T17:11:00.000Z",
      correctedValue: advanced ? "10998801" : correction.payload.correctedValue }] });
  const reads: string[] = [];
  const sent: IntakeRequest[] = [];
  const adopted: IntakeSessionWire[] = [];
  let receipt: Receipt | undefined;
  const client = clientFor(url => {
    reads.push(url);
    return url.includes("/commands/") ? receipt : latest;
  }, request => {
    sent.push(request);
    const recorded = IntakeCommandResultWireSchema.parse({ state: "recorded", request, result: applied(request),
      appliedVersion: advanced ? 3 : null,
      ...(mode === "audited no-op with changed timestamp" ? { noOpVersion: 2 } : {}) });
    assert.ok(recorded.state === "recorded");
    receipt = recorded;
    throw new Error("lost reply");
  });
  let model!: ReturnType<typeof useIntakeCommands>;
  await mount(client, value => { model = value; }, session => { adopted.push(session); });
  await act(async () => model.issue(before, correction, "correct"));
  assert.ok(model.recovery);
  await act(async () => model.recovery?.retry());
  assert.deepEqual([sent.length, model.busy, adopted], [1, true, []]);
  assert.ok(model.recovery && receipt);
  const sessionUrl = `http://intake.test/api/v1/intake/${before.intakeSessionId}`;
  assert.deepEqual(reads, [`${sessionUrl}/commands/${sent[0].commandId}`, sessionUrl]);
  assertReceiptMismatch(latest, receipt);
}

it.each(["audited no-op with changed timestamp", "unaudited no-op with changed timestamp"] as const)(
  "keeps a correction locked after checking %s", assertCorrectionStaysLocked,
);

it("keeps a correction locked after checking an earlier advance from a no-op", () => assertCorrectionStaysLocked("earlier advance from a no-op"));
