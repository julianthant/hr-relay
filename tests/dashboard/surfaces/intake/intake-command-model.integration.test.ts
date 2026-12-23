// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { afterEach, describe, it } from "vitest";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { IntakeWorkspace } from "../../../../src/dashboard/surfaces/intake/intake.js";
import { FIXTURE_BOOTSTRAP } from "../../../support/fixtures/dashboard/fixture-bootstrap.js";
import { verifyIntakeCommand, type useIntakeCommands, type IntakeRequest, type IntakeCommand } from "../../../../src/dashboard/surfaces/intake/intake-command-model.js";
import { IntakeCommandRequestSchema, CommandResultSchema, type CommandResult } from "../../../../src/rules/commands/commands.js";
import { PositiveIntSchema } from "../../../../src/rules/identity/ids.js";
import { DashboardDayWireSchema } from "../../../../src/models/dashboard/projection.js";
import { IntakeCommandResultWireSchema, type IntakeCommandResultWire } from "../../../../src/models/dashboard/workbooks.js";
import { deriveMappingSnapshotHash } from "../../../../src/models/intake/mapping.js";
import { IntakeSessionWireSchema, type IntakeSessionWire } from "../../../../src/models/intake/wire.js";
import { FIXTURE_INTAKE_MAPPING, FIXTURE_INTAKE_VALIDATED, FIXTURE_INTAKE_MANIFEST } from "../../../support/fixtures/dashboard/fixture-intake.js";
import { FIXTURE_DAY_WIRE } from "../../../support/fixtures/dashboard/fixture-queue.js";
import { serverLocalDay } from "../../../../src/dashboard/surfaces/shell/date-navigation-model.js";
import type { CommandExecutor } from "../../../../src/dashboard/app/commands/command-executor.js";
import { FixtureCommandBinding } from "../../../support/helpers/dashboard/command-binding.js";
import { createIntakeAuthority } from "../../../support/fixtures/dashboard/fixture-intake-authority.js";
import { ACTOR, COMMAND_ID, FIXTURE_ZONE, NOW, UnsubscribedDay, applied, capturedExecutor, clientFor, mount, renderRoot, request, unmountRoot, validated } from "../../../support/helpers/dashboard/intake-command-harness.js";

type IntakeReceiptRecord = Extract<IntakeCommandResultWire, { state: "recorded" }>;
const earlierReceiptModes = ["lost", "delayed", "no-op", "unavailable", "mismatched", "missing-version", "read-failed", "refused"] as const;
afterEach(unmountRoot);
async function checkLostReply(before: IntakeSessionWire, command: IntakeCommand, latest: IntakeSessionWire,
  record: (sent: IntakeRequest) => Pick<IntakeReceiptRecord, "appliedVersion" | "noOpVersion" | "result">) {
  const sent: IntakeRequest[] = [];
  const reads: string[] = [];
  const adopted: IntakeSessionWire[] = [];
  const sessionUrl = `http://intake.test/api/v1/intake/${before.intakeSessionId}`;
  let receipt: IntakeReceiptRecord | undefined;
  const client = clientFor(url => {
    reads.push(url);
    return url === sessionUrl ? latest : receipt;
  }, request => {
    sent.push(request);
    receipt = { state: "recorded", request, ...record(request) };
    throw new Error("lost reply");
  });
  let model: ReturnType<typeof useIntakeCommands> | undefined;
  await mount(client, value => { model = value; }, session => { adopted.push(session); });
  await act(async () => {
    assert.ok(model);
    model.issue(before, command, "edit");
  });
  assert.ok(model?.recovery);
  assert.deepEqual(reads, []);
  await act(async () => model?.recovery?.retry());
  assert.equal(sent.length, 1);
  assert.equal(sent[0].requestedBy, ACTOR);
  assert.equal(sent[0].type, command.type);
  assert.deepEqual(sent[0].target, { intakeSessionId: before.intakeSessionId, expectedVersion: before.expectedVersion });
  assert.equal(reads.shift(), `${sessionUrl}/commands/${sent[0].commandId}`);
  assert.ok(reads.every(url => url === sessionUrl));
  const outcome = capturedExecutor()?.retainedAttempts()[0]?.outcome;
  assert.ok(receipt && outcome);
  assert.deepEqual(receipt.request, sent[0]);
  assert.equal(outcome.commandId, sent[0].commandId);
  await unmountRoot();
  return { outcome, receipt, adopted, sessionReads: reads.length, busy: model.busy, recoverable: model.recovery !== null };
}

describe("Intake effect readback through the typed transport", () => {
  it("requires exact session, expected revision and validation effect", async () => {
    const before = FIXTURE_INTAKE_MAPPING;
    const sent = request(before, { type: "validate-intake" });
    for (const [next, expected] of [
      [validated(before), "matched"],
      [{ ...validated(before), expectedVersion: before.expectedVersion }, "mismatch"],
      [{ ...validated(before), expectedVersion: PositiveIntSchema.parse(before.expectedVersion + 2) }, "conflict"],
      [{ ...before, expectedVersion: PositiveIntSchema.parse(before.expectedVersion + 1) }, "mismatch"],
    ] as const) {
      assert.equal((await verifyIntakeCommand(clientFor(() => next), { before, zone: FIXTURE_ZONE }, sent, applied(sent))).state, expected);
    }
    const otherSession = { ...validated(before), intakeSessionId: FIXTURE_INTAKE_VALIDATED.intakeSessionId };
    await assert.rejects(verifyIntakeCommand(clientFor(() => otherSession), { before, zone: FIXTURE_ZONE }, sent, applied(sent)), /intake session identity mismatch/);
    const foreign = { ...applied(sent), affectedTargets: [{ family: "intake" as const, intakeSessionId: FIXTURE_INTAKE_VALIDATED.intakeSessionId }] };
    assert.equal((await verifyIntakeCommand(clientFor(() => validated(before)), { before, zone: FIXTURE_ZONE }, sent, foreign)).state, "mismatch");
    const latest = { ...validated(before), expectedVersion: PositiveIntSchema.parse(before.expectedVersion + 2) };
    const checked = await checkLostReply(before, { type: "validate-intake" }, latest, original => ({
      appliedVersion: before.expectedVersion + 1, result: { ...foreign, commandId: original.commandId },
    }));
    const observation = checked.outcome.cause;
    assert.ok(checked.outcome.kind === "uncertain" && observation && typeof observation === "object" && "cause" in observation);
    assert.ok(observation.cause instanceof Error);
    assert.match(observation.cause.message, /intake command result identity mismatch/u);
    assert.deepEqual([checked.sessionReads, checked.busy, checked.recoverable, checked.adopted], [0, true, true, []]);
  });

  it("reports a direct reply on a newer session as a conflict without reading receipts and confirms only a proving checked receipt", async () => {
    const before = FIXTURE_INTAKE_MAPPING;
    const sent = request(before, { type: "validate-intake" });
    const latest = { ...validated(before), expectedVersion: PositiveIntSchema.parse(before.expectedVersion + 2) };
    const recorded = (appliedVersion: number) => {
      const receipt = IntakeCommandResultWireSchema.parse({ state: "recorded", appliedVersion, request: sent, result: applied(sent) });
      assert.ok(receipt.state === "recorded");
      return receipt;
    };
    const proving = recorded(before.expectedVersion + 1);
    const reads: string[] = [];
    const client = clientFor(url => {
      reads.push(url);
      return url.includes("/commands/") ? proving : latest;
    });
    const verify = (receipt?: IntakeReceiptRecord) => verifyIntakeCommand(client, { before, zone: FIXTURE_ZONE, receipt }, sent, applied(sent));
    assert.equal((await verify()).state, "conflict");
    assert.deepEqual(await verify(proving), { state: "matched", evidence: { session: latest, reply: applied(sent), earlierReceipt: proving } });
    const advanced = recorded(latest.expectedVersion);
    assert.deepEqual(await verify(advanced), { state: "matched", evidence: { session: latest, reply: applied(sent), earlierReceipt: advanced } });
    assert.equal((await verify(recorded(latest.expectedVersion + 1))).state, "mismatch");
    assert.equal((await verify(recorded(before.expectedVersion))).state, "mismatch");
    assert.equal(reads.length, 5);
    assert.equal(reads.some(url => url.includes("/commands/")), false);
  });
  it("proves mapping, correction, exclusion and layout clearing, including a real no-op", async () => {
    const before = FIXTURE_INTAKE_MAPPING;
    const held = before.bindings[0];
    assert.ok(held);
    assert.ok(before.headerFingerprint !== null);
    const mappingCommand = { type: "confirm-intake-mapping", payload: { targetFieldId: held.targetFieldId, sourceColumnId: held.sourceColumnId, headerFingerprint: before.headerFingerprint } } satisfies IntakeCommand;
    const mapping = request(before, mappingCommand);
    assert.equal((await verifyIntakeCommand(clientFor(() => before), { before, zone: FIXTURE_ZONE }, mapping, applied(mapping))).state, "matched");
    const changedVersion = { ...before, expectedVersion: PositiveIntSchema.parse(before.expectedVersion + 1) };
    assert.equal((await verifyIntakeCommand(clientFor(() => changedVersion), { before, zone: FIXTURE_ZONE }, mapping, applied(mapping))).state, "conflict");
    const correction = request(before, { type: "correct-intake-row", payload: { sourceRow: 1, field: held.targetFieldId, correctedValue: "10456712" } });
    const corrected = IntakeSessionWireSchema.parse({ ...changedVersion, corrections: [{ sourceRow: 1, field: held.targetFieldId, correctedValue: "10456712", correctedAt: NOW }] });
    assert.equal((await verifyIntakeCommand(clientFor(() => corrected), { before, zone: FIXTURE_ZONE }, correction, applied(correction))).state, "matched");
    assert.equal((await verifyIntakeCommand(clientFor(() => changedVersion), { before, zone: FIXTURE_ZONE }, correction, applied(correction))).state, "mismatch");
    const exclusion = request(before, { type: "exclude-intake-row", payload: { sourceRow: 1, reason: "Reviewed fixture exclusion" } });
    const excluded = { ...changedVersion, exclusions: [{ sourceRow: 1, reason: "Reviewed fixture exclusion", excludedAt: NOW }] };
    assert.equal((await verifyIntakeCommand(clientFor(() => excluded), { before, zone: FIXTURE_ZONE }, exclusion, applied(exclusion))).state, "matched");
    const inspect = request(before, { type: "inspect-intake", payload: { headerRowIndex: 1 } });
    assert.equal((await verifyIntakeCommand(clientFor(() => ({ ...changedVersion, headerRowIndex: 1, bindings: [] })), { before, zone: FIXTURE_ZONE }, inspect, applied(inspect))).state, "matched");
    assert.equal((await verifyIntakeCommand(clientFor(() => ({ ...changedVersion, headerRowIndex: 1 })), { before, zone: FIXTURE_ZONE }, inspect, applied(inspect))).state, "mismatch");
    const latest = { ...corrected, expectedVersion: PositiveIntSchema.parse(changedVersion.expectedVersion + 1) };
    const unbound = { ...before, bindings: before.bindings.filter(binding => binding.targetFieldId !== held.targetFieldId) };
    for (const { basis, version } of [{ basis: before, version: null }, { basis: unbound, version: changedVersion.expectedVersion }]) {
      const checked = await checkLostReply(basis, mappingCommand, latest, original => ({
        appliedVersion: version, ...(version === null ? { noOpVersion: basis.expectedVersion } : {}), result: applied(original),
      }));
      assert.ok(checked.outcome.kind === "confirmed");
      assert.deepEqual(checked.outcome.readback, { session: latest, reply: applied(checked.receipt.request), earlierReceipt: checked.receipt });
      assert.equal(checked.receipt.appliedVersion, version);
      assert.deepEqual([checked.sessionReads, checked.busy, checked.recoverable, checked.adopted], [1, false, false, [latest]]);
    }
    const missingVersion = await checkLostReply(unbound, mappingCommand, latest, original => ({
      appliedVersion: null, result: applied(original),
    }));
    const observation = missingVersion.outcome.cause;
    assert.ok(missingVersion.outcome.kind === "uncertain" && observation && typeof observation === "object" && "cause" in observation);
    assert.deepEqual(observation.cause, { state: "mismatch", evidence: { session: latest, reply: missingVersion.receipt.result } });
    assert.deepEqual([missingVersion.sessionReads, missingVersion.busy, missingVersion.recoverable, missingVersion.adopted], [1, true, true, []]);
    const conflict = await checkLostReply(before, { type: "inspect-intake", payload: { comparisonManifestId: FIXTURE_INTAKE_MANIFEST.intakeManifestId } }, latest, original => ({
      appliedVersion: null, result: CommandResultSchema.parse({ state: "conflict", commandId: original.commandId, currentVersion: latest.expectedVersion, message: "Comparison revision changed." }),
    }));
    assert.deepEqual([conflict.outcome.kind, conflict.outcome.reply], ["conflict", conflict.receipt.result]);
    assert.deepEqual([conflict.sessionReads, conflict.busy, conflict.recoverable, conflict.adopted], [0, false, false, []]);
  });
  it("distinguishes automatic prior comparison from explicit persisted selection and exact no-op", async () => {
    const rerun = FIXTURE_INTAKE_MANIFEST.rerun;
    assert.ok(rerun);
    const before = { ...FIXTURE_INTAKE_MAPPING, rerun };
    const sent = request(before, { type: "inspect-intake", payload: { comparisonManifestId: rerun.intakeManifestId } });
    const selected = IntakeSessionWireSchema.parse({ ...before, expectedVersion: before.expectedVersion + 1, comparisonManifestId: rerun.intakeManifestId });
    assert.equal((await verifyIntakeCommand(clientFor(() => selected), { before, zone: FIXTURE_ZONE }, sent, applied(sent))).state, "matched");
    assert.equal((await verifyIntakeCommand(clientFor(() => ({ ...before, expectedVersion: selected.expectedVersion })), { before, zone: FIXTURE_ZONE }, sent, applied(sent))).state, "mismatch");
    const repeated = request(selected, { type: "inspect-intake", payload: { comparisonManifestId: rerun.intakeManifestId } });
    assert.equal((await verifyIntakeCommand(clientFor(() => selected), { before: selected, zone: FIXTURE_ZONE }, repeated, applied(repeated))).state, "matched");
  });

  it("confirms enqueue only with the reserved manifest and every exact run relationship", async () => {
    const fixture = FIXTURE_INTAKE_MANIFEST;
    assert.ok(fixture.manifest);
    assert.ok(fixture.headerRowIndex !== null && fixture.headerFingerprint !== null);
    const terminal = { ...fixture, manifest: { ...fixture.manifest, mappingSnapshotHash: deriveMappingSnapshotHash({ workflow: fixture.workflow,
      sheet: fixture.sheet, headerRowIndex: fixture.headerRowIndex, headerFingerprint: fixture.headerFingerprint, bindings: fixture.bindings, constants: fixture.constants }) } };
    const before = IntakeSessionWireSchema.parse({ ...FIXTURE_INTAKE_VALIDATED, intakeSessionId: terminal.intakeSessionId,
      reservedManifestId: terminal.intakeManifestId, reviewBinding: "a".repeat(64), validation: terminal.validation });
    const sent = request(before, { type: "enqueue-intake-manifest", payload: { dryRun: true, reviewBinding: before.reviewBinding } });
    const template = FIXTURE_DAY_WIRE.queueSurfaces[0];
    assert.ok(template);
    const rows = terminal.manifest.validRows.map((row, index) => ({ ...template,
      runId: `11111111-1111-4111-8111-${String(index + 1).padStart(12, "0")}`,
      itemId: row.itemId, workflowId: before.workflow, dryRun: true, actorId: ACTOR, descriptorHash: terminal.manifest.workflowContractFingerprint,
      session: { state: "present" as const, itemScope: before.workflow === "person-lookup" ? "session" as const : "workflow" as const, sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        origin: { kind: "intake-manifest" as const, intakeManifestId: terminal.manifest.manifestId, actorId: ACTOR } },
    }));
    const reply = applied(sent, rows.map(row => row.runId));
    for (const [surfaces, expected] of [
      [rows, "matched"], [rows.slice(1), "mismatch"],
      [rows.map(row => ({ ...row, session: { state: "absent", reason: "No relationship" } })), "mismatch"],
      [rows.map(row => ({ ...row, session: { ...row.session, origin: { ...row.session.origin, actorId: "other-operator" } } })), "mismatch"],
      [rows.map(row => ({ ...row, dryRun: false })), "mismatch"],
      [rows.map(row => ({ ...row, descriptorHash: "b".repeat(64) })), "mismatch"],
      [rows.map(row => ({ ...row, actorId: "other-operator" })), "mismatch"],
    ] as const) {
      const queue = DashboardDayWireSchema.parse({ ...FIXTURE_DAY_WIRE, queueSurfaces: surfaces });
      assert.equal((await verifyIntakeCommand(clientFor(() => terminal, undefined, queue), { before, zone: FIXTURE_ZONE }, sent, reply)).state, expected);
    }
    const otherReservation = IntakeSessionWireSchema.parse({ ...before, reservedManifestId: COMMAND_ID });
    assert.equal((await verifyIntakeCommand(clientFor(() => terminal), { before: otherReservation, zone: FIXTURE_ZONE }, sent, reply)).state, "mismatch");
  });
});
function receiptResponse(mode: string, record: IntakeCommandResultWire): Response {
  if (mode === "unavailable") return Response.json({ state: "unavailable" });
  if (mode === "mismatched") {
    assert.ok(record.state === "recorded" && record.request.type === "correct-intake-row");
    return Response.json({ ...record, request: { ...record.request, payload: { ...record.request.payload, correctedValue: "10101010" } } });
  }
  if (mode === "missing-version") return Response.json({ ...record, appliedVersion: null });
  return Response.json(record);
}

function assertEarlierOutcome(retained: ReturnType<CommandExecutor["retainedAttempts"]>[number], latest: IntakeSessionWire, receipt: IntakeCommandResultWire | undefined, request: IntakeRequest) {
  assert.equal(retained.outcome?.kind, "confirmed");
  if (retained.outcome?.kind !== "confirmed") throw new Error("command not confirmed");
  assert.deepEqual(retained.outcome.readback, { session: latest, reply: applied(request), earlierReceipt: receipt });
  assert.ok(receipt?.state === "recorded");
  assert.equal(receipt.appliedVersion, request.type === "inspect-intake" ? null : request.target.expectedVersion + 1);
}

function assertEarlierReceiptSettlement({ mode, model, adopted, latest, actualReceipt, sent }: {
  mode: (typeof earlierReceiptModes)[number];
  model: ReturnType<typeof useIntakeCommands>;
  adopted: IntakeSessionWire[];
  latest: IntakeSessionWire;
  actualReceipt: IntakeCommandResultWire | undefined;
  sent: IntakeRequest[];
}) {
  assert.equal(latest.corrections.find(row => row.sourceRow === 2 && row.field === "emplId")?.correctedValue, "10998801");
  assert.equal(sent.length, 1);
  const settledExecutor = capturedExecutor();
  assert.ok(settledExecutor);
  const retained = settledExecutor.retainedAttempts()[0];
  if (mode === "lost" || mode === "no-op") {
    assert.deepEqual(adopted, [latest]);
    assert.equal(model.recovery, null);
    assert.equal(model.busy, false);
    assertEarlierOutcome(retained, latest, actualReceipt, sent[0]);
  } else if (mode === "delayed") {
    assert.equal(retained.outcome?.kind, "conflict");
    assert.equal(model.problem?.kind, "conflict");
    assert.equal(model.problem?.kind === "conflict" && model.problem.applied, true);
    assert.equal(actualReceipt, undefined);
    assert.equal(model.recovery, null);
    assert.equal(model.busy, false);
    assert.deepEqual(adopted, []);
  } else if (mode === "refused") {
    assert.equal(retained.outcome?.kind, "refused");
    assert.equal(model.problem?.kind, "rejected");
    assert.equal(model.recovery, null);
    assert.equal(model.busy, false);
    assert.deepEqual(adopted, []);
  } else {
    assert.equal(retained.outcome?.kind, "uncertain");
    assert.ok(model.recovery);
    assert.equal(model.busy, true);
    assert.deepEqual(adopted, []);
  }
}

describe("mounted Intake shares retained executor attempts", () => {
  it("the actual all-mock workspace validates with a loaded session and an unsubscribed day", async () => {
    let session = FIXTURE_INTAKE_MAPPING;
    const sent: IntakeRequest[] = [];
    const client = clientFor(() => session, command => { sent.push(command); session = validated(); return applied(command); });
    await renderRoot(createElement(DashboardClientProvider, { client,
      children: createElement(FixtureCommandBinding, { actorId: ACTOR, children: createElement(UnsubscribedDay, { children: createElement(IntakeWorkspace, {
        workflowLabel: "Fixture workflow", actorId: "stale-prop-actor", supportsDryRun: true,
        sessionId: session.intakeSessionId, onClose: () => undefined, onEnqueued: () => undefined,
      }) }) }) }));
    const validate = [...document.querySelectorAll("button")].find(button => button.textContent?.trim() === "Check rows");
    assert.ok(validate);
    await act(async () => { validate.click(); });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].requestedBy, ACTOR);
    assert.equal(sent[0].requestedAt, FIXTURE_BOOTSTRAP.serverClock.now);
    assert.ok([...document.querySelectorAll("button")].some(button => button.textContent?.trim() === "Check rows again"));
    assert.ok(!document.body.textContent?.includes("Recover exact command"));
  });

  it("the workspace shows progress only on the mapping suggestion that was pressed", async () => {
    const [suggestion] = FIXTURE_INTAKE_MAPPING.suggestions.filter(entry => entry.targetFieldId === "name");
    const other = FIXTURE_INTAKE_MAPPING.columns.find(column => column.sourceColumnId !== suggestion?.sourceColumnId);
    assert.ok(suggestion !== undefined && other !== undefined);
    const session = IntakeSessionWireSchema.parse({ ...FIXTURE_INTAKE_MAPPING, bindings: [],
      suggestions: [suggestion, { ...suggestion, sourceColumnId: other.sourceColumnId }] });
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const client = clientFor(() => session, async command => { await held; return applied(command); });
    const host = await renderRoot(createElement(DashboardClientProvider, { client,
      children: createElement(FixtureCommandBinding, { actorId: ACTOR, children: createElement(UnsubscribedDay, { children: createElement(IntakeWorkspace, {
        workflowLabel: "Fixture workflow", actorId: ACTOR, supportsDryRun: true,
        sessionId: session.intakeSessionId, onClose: () => undefined, onEnqueued: () => undefined,
      }) }) }) }));
    const suggested = () => [...host.querySelectorAll("button")].filter(button => button.textContent?.startsWith("Use ") === true);
    assert.equal(suggested().length, 2);
    await act(async () => { suggested()[1].click(); });
    assert.deepEqual(suggested().map(button => button.getAttribute("aria-busy")), [null, "true"]);
    await act(async () => { release(); await held; });
  });

  it("ordinary Intake commands dispatch and prove their effects without a subscribed workflow day", async () => {
    let session = FIXTURE_INTAKE_MAPPING;
    const sent: IntakeRequest[] = [];
    const held = session.bindings[0];
    assert.ok(held);
    const client = clientFor(() => session, command => {
      sent.push(command);
      switch (command.type) {
        case "inspect-intake": case "confirm-intake-mapping": break;
        case "correct-intake-row": session = IntakeSessionWireSchema.parse({ ...session, expectedVersion: session.expectedVersion + 1,
          corrections: [{ ...command.payload, correctedAt: NOW }] }); break;
        case "exclude-intake-row": session = IntakeSessionWireSchema.parse({ ...session, expectedVersion: session.expectedVersion + 1,
          exclusions: [{ ...command.payload, excludedAt: NOW }] }); break;
        case "validate-intake": session = validated(session); break;
        case "enqueue-intake-manifest": throw new Error("enqueue is outside this ordinary command test");
      }
      return applied(command);
    });
    let model!: ReturnType<typeof useIntakeCommands>;
    const adopted: IntakeSessionWire[] = [];
    await mount(client, value => { model = value; }, value => { adopted.push(value); }, { unsubscribed: true });
    const commands: IntakeCommand[] = [
      { type: "inspect-intake", payload: {} },
      { type: "confirm-intake-mapping", payload: { targetFieldId: held.targetFieldId, sourceColumnId: held.sourceColumnId, headerFingerprint: session.headerFingerprint ?? "" } },
      { type: "correct-intake-row", payload: { sourceRow: 1, field: held.targetFieldId, correctedValue: "10456712" } },
      { type: "exclude-intake-row", payload: { sourceRow: 1, reason: "Reviewed fixture exclusion" } },
      { type: "validate-intake" },
    ];
    for (const command of commands) {
      await act(async () => { model.issue(session, command, command.type); });
      assert.equal(model.problem, null);
      assert.equal(model.recovery, null);
    }
    assert.equal(sent.length, commands.length);
    assert.equal(adopted.length, commands.length);
    assert.equal(adopted.at(-1)?.state, "validated");
  });

  it("retains a lost reply across unmount and reads its exact receipt without dispatch", async () => {
    const sent: IntakeRequest[] = [];
    const before = FIXTURE_INTAKE_MAPPING;
    const client = clientFor(url => url.includes("/commands/") ? { state: "recorded", appliedVersion: before.expectedVersion + 1,
      request: { ...sent[0], requestedAt: "2026-08-03T17:15:00.000Z" }, result: applied(sent[0]) } : validated(before), command => {
      sent.push(command);
      if (sent.length === 1) throw new Error("private transport cause");
      return applied(command);
    });
    let model!: ReturnType<typeof useIntakeCommands>;
    const capture = (next: typeof model) => { model = next; };
    const adopted: IntakeSessionWire[] = [];
    const adopt = (session: IntakeSessionWire) => { adopted.push(session); };
    await mount(client, capture, adopt);
    await act(async () => { model.issue(before, { type: "validate-intake" }, "validate"); });
    assert.equal(adopted.length, 0);
    assert.ok(model.recovery);
    assert.ok(!model.problem?.message.includes("private transport cause"));
    await mount(client, capture, adopt, { visible: false });
    await mount(client, capture, adopt);
    await act(async () => { model.issue(before, { type: "inspect-intake", payload: {} }, "inspect"); });
    assert.equal(sent.length, 1);
    await act(async () => { model.recovery?.retry(); });
    assert.equal(sent.length, 1);
    assert.equal(adopted.length, 1);
    assert.equal(model.recovery, null);
  });

  it.each(earlierReceiptModes)(
    "settles an earlier actual command against a later Intake edit only with its exact receipt: %s", async mode => {
      const authority = await createIntakeAuthority();
      try {
        const uploaded = (await authority.upload()).session;
        const target = { targetFieldId: "emplId", sourceColumnId: uploaded.columns[0].sourceColumnId, headerFingerprint: uploaded.headerFingerprint };
        assert.equal(CommandResultSchema.parse(await (await authority.post(authority.request(uploaded, "confirm-intake-mapping", target))).json()).state, "applied");
        const before = await authority.intake.read(uploaded.intakeSessionId);
        const original: IntakeCommand = mode === "no-op" ? { type: "inspect-intake", payload: {} }
          : { type: "correct-intake-row", payload: { sourceRow: mode === "refused" ? 999 : 2, field: "emplId", correctedValue: "10456712" } };
        const laterEdit = async () => {
          const current = await authority.intake.read(before.intakeSessionId);
          const result = await authority.post(authority.request(current, "correct-intake-row", { sourceRow: 2, field: "emplId", correctedValue: "10998801" }));
          assert.equal(CommandResultSchema.parse(await result.json()).state, "applied");
        };
        const sent: IntakeRequest[] = [];
        let actualReceipt: IntakeCommandResultWire | undefined;
        const client = createDashboardClient({ baseUrl: "http://intake.test", fetchImpl: async (url, init) => {
          if (init?.method === "POST") {
            assert.ok(typeof init.body === "string");
            const request = IntakeCommandRequestSchema.parse(JSON.parse(init.body));
            sent.push(request);
            const response = await authority.post(request);
            if (mode === "delayed") {
              await laterEdit();
              return response;
            }
            throw new Error("lost response");
          }
          if (!url.includes("/commands/")) {
            if (mode === "read-failed") throw new Error("session read failed");
            return authority.app.request(url);
          }
          actualReceipt = IntakeCommandResultWireSchema.parse(await (await authority.app.request(url)).json());
          return receiptResponse(mode, actualReceipt);
        } });
        let model!: ReturnType<typeof useIntakeCommands>;
        const capture = (value: typeof model) => { model = value; };
        const adopted: IntakeSessionWire[] = [];
        const adopt = (session: IntakeSessionWire) => { adopted.push(session); };
        const options = { sessionId: before.intakeSessionId };
        await mount(client, capture, adopt, options);
        await act(async () => model.issue(before, original, "edit"));
        if (mode !== "delayed") {
          assert.ok(model.recovery);
          await laterEdit();
          for (let i = 0; i < 2; i++) {
            await mount(client, capture, adopt, { ...options, visible: false });
            await mount(client, capture, adopt, options);
          }
          if (mode === "lost") {
            await mount(client, capture, adopt, { ...options, actorId: "other-operator" });
            await act(async () => model.recovery?.retry());
            assert.deepEqual(adopted, []);
            assert.equal(actualReceipt, undefined);
            await mount(client, capture, adopt, options);
          }
          await act(async () => model.recovery?.retry());
        }
        const latest = await authority.intake.read(before.intakeSessionId);
        assertEarlierReceiptSettlement({ mode, model, adopted, latest, actualReceipt, sent });
      } finally { await authority.close(); }
    });

  it.each(["unavailable", "wrong-source", "altered-payload", "wrong-target", "wrong-version", "wrong-actor", "wrong-command"] as const)("keeps recovery uncertain and locked for %s receipts without another POST", async kind => {
    const sent: IntakeRequest[] = [];
    const reads: string[] = [];
    const before = FIXTURE_INTAKE_MAPPING;
    const client = clientFor(url => {
      reads.push(url);
      if (!url.includes("/commands/")) return validated(before);
      if (kind === "unavailable") return { state: "unavailable" };
      const original = sent[0];
      const request = kind === "wrong-source" ? { ...original, source: "intake-workspace" }
        : kind === "wrong-target" ? { ...original, target: { ...original.target, intakeSessionId: FIXTURE_INTAKE_VALIDATED.intakeSessionId } }
        : kind === "wrong-version" ? { ...original, target: { ...original.target, expectedVersion: PositiveIntSchema.parse(original.target.expectedVersion + 1) } }
        : kind === "wrong-actor" ? { ...original, requestedBy: "other-operator" }
        : kind === "wrong-command" ? { ...original, commandId: COMMAND_ID }
        : { ...original, type: "inspect-intake", payload: {} };
      return { state: "recorded", appliedVersion: before.expectedVersion + 1, request, result: applied(original) };
    }, command => { sent.push(command); throw new Error("lost delivery"); });
    let model!: ReturnType<typeof useIntakeCommands>;
    const adopted: IntakeSessionWire[] = [];
    await mount(client, value => { model = value; }, value => { adopted.push(value); });
    await act(async () => model.issue(before, { type: "validate-intake" }, "validate"));
    await act(async () => model.recovery?.retry());
    assert.equal(sent.length, 1); assert.equal(sent[0].source, "dashboard");
    assert.deepEqual(reads, [`http://intake.test/api/v1/intake/${before.intakeSessionId}/commands/${sent[0].commandId}`]);
    assert.equal(adopted.length, 0); assert.ok(model.recovery); assert.equal(model.busy, true);
    await act(async () => model.issue(before, { type: "inspect-intake", payload: {} }, "inspect"));
    assert.equal(sent.length, 1);
  });

  it("clears local pending after scope replacement, suppresses late adoption and refuses another actor recovery", async () => {
    let release!: (reply: CommandResult) => void;
    const sent: IntakeRequest[] = [];
    const client = clientFor(() => validated(), command => { sent.push(command); return new Promise<CommandResult>(resolve => { release = resolve; }); });
    let model!: ReturnType<typeof useIntakeCommands>;
    const capture = (next: typeof model) => { model = next; };
    const adopted: IntakeSessionWire[] = [];
    const adopt = (session: IntakeSessionWire) => { adopted.push(session); };
    await mount(client, capture, adopt);
    await act(async () => { model.issue(FIXTURE_INTAKE_MAPPING, { type: "validate-intake" }, "validate"); });
    assert.equal(model.pending, "validate");
    await mount(client, capture, adopt, { actorId: "other-operator", requestKey: 1 });
    assert.equal(model.pending, null);
    assert.ok(model.recovery);
    await act(async () => { release(applied(sent[0])); });
    assert.equal(adopted.length, 0);
    await act(async () => { model.recovery?.retry(); });
    assert.equal(sent.length, 1);
    assert.equal(adopted.length, 0);
  });

  it.each(["ack-lost", "not-applied", "duplicate-queue-run", "omitted-binding", "mismatched-binding"] as const)("exact enqueue recovery reads only recorded receipts after midnight: %s", async (firstDelivery) => {
    const fixture = FIXTURE_INTAKE_MANIFEST;
    assert.ok(fixture.manifest && fixture.headerRowIndex !== null && fixture.headerFingerprint !== null);
    const before = IntakeSessionWireSchema.parse({ ...FIXTURE_INTAKE_VALIDATED, intakeSessionId: FIXTURE_INTAKE_MAPPING.intakeSessionId,
      reservedManifestId: fixture.intakeManifestId, reviewBinding: "a".repeat(64), validation: fixture.validation });
    const terminal = { ...fixture, intakeSessionId: before.intakeSessionId, manifest: { ...fixture.manifest,
      mappingSnapshotHash: deriveMappingSnapshotHash({ workflow: before.workflow, sheet: before.sheet,
        headerRowIndex: fixture.headerRowIndex, headerFingerprint: fixture.headerFingerprint, bindings: before.bindings, constants: before.constants }) } };
    const template = FIXTURE_DAY_WIRE.queueSurfaces[0];
    assert.ok(template);
    const rows = terminal.manifest.validRows.map((row, index) => ({ ...template,
      runId: `22222222-2222-4222-8222-${String(index + 1).padStart(12, "0")}`, itemId: row.itemId,
      workflowId: before.workflow, dryRun: true, actorId: ACTOR, descriptorHash: terminal.manifest.workflowContractFingerprint,
      session: { state: "present" as const, itemScope: before.workflow === "person-lookup" ? "session" as const : "workflow" as const, sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        origin: { kind: "intake-manifest" as const, intakeManifestId: terminal.manifest.manifestId, actorId: ACTOR } },
    }));
    const originalDay = serverLocalDay({ now: FIXTURE_BOOTSTRAP.serverClock.now, zone: FIXTURE_BOOTSTRAP.serverClock.zone });
    const tomorrow = new Date(`${originalDay}T00:00:00.000Z`); tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    const dayReads: string[] = [];
    const sent: IntakeRequest[] = [];
    const client = createDashboardClient({ baseUrl: "http://intake.test", fetchImpl: async (url, init) => {
      let body: unknown;
      if (init?.method === "POST") {
        assert.ok(typeof init.body === "string");
        const command = IntakeCommandRequestSchema.parse(JSON.parse(init.body));
        sent.push(command);
        throw new Error(firstDelivery === "not-applied" ? "delivery did not apply" : "lost enqueue reply");
      } else if (url.includes("/commands/")) {
        body = firstDelivery === "not-applied" ? { state: "unavailable" } : { state: "recorded", appliedVersion: before.expectedVersion + 1, request: sent[0], result: applied(sent[0], rows.map(row => row.runId)) };
      } else if (url.includes("/dashboard?")) {
        const day = new URL(url).searchParams.get("day");
        assert.ok(day); dayReads.push(day);
        body = { ...FIXTURE_DAY_WIRE, day: serverLocalDay({ now: terminal.manifest.createdAt, zone: FIXTURE_BOOTSTRAP.serverClock.zone }),
          queueSurfaces: rows.map((row, index) => firstDelivery === "duplicate-queue-run" && index === 1 ? { ...row, runId: rows[0].runId } : row) };
      } else body = terminal;
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    } });
    let model!: ReturnType<typeof useIntakeCommands>;
    const adopted: IntakeSessionWire[] = [];
    const open = (options?: Parameters<typeof mount>[3]) => mount(client, value => { model = value; }, value => { adopted.push(value); }, options);
    await open();
    const reviewBinding = firstDelivery === "mismatched-binding" ? "b".repeat(64) : before.reviewBinding;
    await act(async () => { model.issue(before, { type: "enqueue-intake-manifest", payload: firstDelivery === "omitted-binding" ? { dryRun: true } : { dryRun: true, reviewBinding } }, "run"); });
    assert.ok(model.recovery);
    await open({ requestKey: 1, unsubscribed: true, today: tomorrow.toISOString().slice(0, 10) });
    await act(async () => { model.recovery?.retry(); });
    assert.deepEqual([sent.length, dayReads], [1, firstDelivery === "ack-lost" || firstDelivery === "duplicate-queue-run" ? [originalDay] : []]);
    assert.equal(adopted.length, firstDelivery === "ack-lost" ? 1 : 0);
    if (firstDelivery === "ack-lost") assert.equal(model.recovery, null);
    else { assert.ok(model.recovery); assert.equal(model.busy, true); }
  });

  it("captured issue callbacks cannot dispatch after unmount or view replacement", async () => {
    const sent: IntakeRequest[] = [];
    const client = clientFor(() => validated(), command => { sent.push(command); return applied(command); });
    let model!: ReturnType<typeof useIntakeCommands>;
    const capture = (value: typeof model) => { model = value; };
    const adopt = () => undefined;
    await mount(client, capture, adopt);
    const unmountedIssue = model.issue;
    const executor = capturedExecutor();
    assert.ok(executor);
    const count = executor.retainedAttempts().length;
    await mount(client, capture, adopt, { visible: false });
    await act(async () => { unmountedIssue(FIXTURE_INTAKE_MAPPING, { type: "validate-intake" }, "validate"); });
    assert.equal(sent.length, 0);
    assert.equal(executor.retainedAttempts().length, count);
    await mount(client, capture, adopt);
    const replacedIssue = model.issue;
    await mount(client, capture, adopt, { requestKey: 1 });
    await act(async () => { replacedIssue(FIXTURE_INTAKE_MAPPING, { type: "validate-intake" }, "validate"); });
    assert.equal(sent.length, 0);
    assert.equal(executor.retainedAttempts().length, count);
  });

  it("captured recovery callbacks cannot read receipts after unmount or view replacement", async () => {
    const sent: IntakeRequest[] = [];
    const client = clientFor(() => validated(), command => { sent.push(command); throw new Error("lost delivery"); });
    let model!: ReturnType<typeof useIntakeCommands>;
    const capture = (value: typeof model) => { model = value; };
    const adopt = () => undefined;
    await mount(client, capture, adopt);
    await act(async () => { model.issue(FIXTURE_INTAKE_MAPPING, { type: "validate-intake" }, "validate"); });
    assert.ok(model.recovery);
    const executor = capturedExecutor();
    assert.ok(executor);
    const count = executor.retainedAttempts().length;
    const unmountedRecovery = model.recovery.retry;
    await mount(client, capture, adopt, { visible: false });
    await act(async () => { unmountedRecovery(); });
    assert.equal(sent.length, 1);
    assert.equal(executor.retainedAttempts().length, count);
    await mount(client, capture, adopt);
    assert.ok(model.recovery);
    const replacedRecovery = model.recovery.retry;
    await mount(client, capture, adopt, { requestKey: 1 });
    await act(async () => { replacedRecovery(); });
    assert.equal(sent.length, 1);
    assert.equal(executor.retainedAttempts().length, count);
  });

  it("refuses invalid composition before sending and uses binding actor and served time", async () => {
    const sent: IntakeRequest[] = [];
    const client = clientFor(() => validated(), command => { sent.push(command); return applied(command); });
    let model!: ReturnType<typeof useIntakeCommands>;
    await mount(client, value => { model = value; }, () => undefined);
    await act(async () => { model.issue(FIXTURE_INTAKE_MAPPING, { type: "confirm-intake-mapping", payload: { targetFieldId: "", sourceColumnId: "", headerFingerprint: "" } }, "bind"); });
    assert.equal(sent.length, 0);
    assert.equal(model.problem?.kind, "not-sent");
    assert.equal(model.recovery, null);
    await act(async () => { model.issue(FIXTURE_INTAKE_MAPPING, { type: "validate-intake" }, "validate"); });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].requestedBy, ACTOR);
    assert.equal(sent[0].requestedAt, FIXTURE_BOOTSTRAP.serverClock.now);
  });
});
