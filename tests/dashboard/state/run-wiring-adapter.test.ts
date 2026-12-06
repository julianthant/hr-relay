// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { describe, it } from "vitest";
import type { DashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardCommandBindingProvider } from "../../../src/dashboard/state/client-context.js";
import { readRunLogs } from "../../../src/dashboard/state/run-log-adapter.js";
import { projectRunLogs, useRunWiring } from "../../../src/dashboard/state/run-wiring-adapter.js";
import { LogSample } from "../../../src/dashboard/surfaces/run-detail/logs/log-sample.js";
import { LogPreview } from "../../support/fixtures/dashboard/log-preview/log-preview.js";
import { RunDetailWireSchema, NotePageSchema, RunDetailSectionResponseSchema } from "../../../src/models/dashboard/run-detail.js";
import { appendLogPage } from "../../../src/dashboard/surfaces/run-detail/logs-model.js";
import { FIXTURE_RUN_DETAILS, FIXTURE_SECTIONS } from "../../support/helpers/dashboard/mock-world/fixture-detail.js";
import { FIXTURE_START_PICKER_DAY_WIRE } from "../../support/helpers/dashboard/mock-world/fixture-start.js";
import { FIXTURE_IDS } from "../../support/fixtures/dashboard/fixture-queue.js";
import { QueueSurfaceWireSchema } from "../../../src/models/dashboard/projection.js";
import { queueParentFixture } from "../../support/helpers/dashboard/queue-parent-fixture.js";
import { CommandExecutor, type CommandOutcome } from "../../../src/dashboard/app/commands/command-executor.js";
import { DashboardCommandRequestSchema, type DashboardCommandRequest } from "../../../src/rules/commands/commands.js";
import type { DashboardCommandBinding } from "../../../src/dashboard/app/dashboard-app-model.js";
import { RowRevisionSchema, WireErrorSchema } from "../../../src/models/dashboard/primitives.js";
import type { LogSelection } from "../../../src/dashboard/surfaces/run-detail/logs/log-selection-model.js";
import { projectDecision, rowActionOption } from "../../../src/backend/runs/decisions/project-decision.js";
import { AT, GATE_NODE, NOTE, OTHER, RUN, clientFor, detail, identityFixtures, nativeOf, page, selection } from "../../support/helpers/dashboard/run-wiring-logs-fixtures.js";
import { TipClient, bound, commandBindingFixture, refused, serveRows, unreadable } from "../../support/helpers/dashboard/run-wiring-logs-harness.js";
import { runWiringRoots } from "../../support/helpers/dashboard/run-wiring-harness.js";

const openRoot = runWiringRoots({ animationFrames: true });

async function mount(element: ReturnType<typeof createElement>) {
  const root = openRoot();
  await act(async () => root.render(element));
  return root;
}

describe("served Logs wiring", () => {
  it("keeps child Retry in its own header and locks it to the exact pending or uncertain command", async () => {
    const h = commandBindingFixture();
    let selected: LogSelection = { ...selection(), row: QueueSurfaceWireSchema.parse({ ...selection().row,
      parent: queueParentFixture(OTHER), status: "failed", endedAt: { state: "present", value: AT },
      actions: [{ kind: "command", key: "retry", command: "retry", label: "Retry child", icon: "retry", intent: "neutral", placement: ["footer"], expectedVersion: selection().row.rowRevision }] }) };
    const sent: DashboardCommandRequest[] = [];
    let release: (() => void) | undefined;
    const client: DashboardClient = { ...h.client, runDetail: async () => detail(selected),
      runSection: async () => RunDetailSectionResponseSchema.parse({ section: "logs", payload: page() }),
      executeCommand: async raw => {
        sent.push(DashboardCommandRequestSchema.parse(raw));
        if (sent.length === 1) await new Promise<void>(resolve => { release = resolve; });
        throw new Error("Synthetic lost response");
      } };
    const scope = { ...h.binding.scope, client };
    const binding: DashboardCommandBinding = { ...h.binding, scope, executor: new CommandExecutor(() => scope),
      authority: { ...h.binding.authority, epoch: { ...h.binding.authority.epoch, client } } };
    await serveRows(h.binding.authority.dayState.rows, client, RUN);
    let pending: Promise<CommandOutcome> | undefined;
    const render = () => createElement(TipClient, { client, children: createElement(DashboardCommandBindingProvider, { binding,
      children: createElement(LogSample, { selection: selected, onAction: (action, target) => {
        assert.equal(action.kind, "command");
        assert.deepEqual(target, { runId: selected.row.runId, expectedVersion: selected.row.rowRevision });
        pending = binding.executor.execute(DashboardCommandRequestSchema.parse({ family: "run", type: "retry", commandId: NOTE,
          requestedAt: AT, requestedBy: scope.actorId, source: "run-detail", target }), { scope, readback: async () => ({ state: "mismatch", evidence: "Synthetic unconfirmed readback" }) });
      } }) }) });
    const root = await mount(render());
    const retry = document.querySelector<HTMLButtonElement>('header button[aria-label="Retry child"]'); assert.ok(retry);
    assert.equal(retry.disabled, false);
    await act(async () => retry.click());
    assert.equal(sent.length, 1);
    await act(async () => root.render(render()));
    assert.equal(retry.disabled, true);
    assert.match(document.querySelector("header")?.textContent ?? "", /Pending/u);
    await act(async () => { assert.ok(release); release(); await pending; root.render(render()); });
    const replay = [...document.querySelectorAll<HTMLButtonElement>("header button")].find(button => button.textContent === "Replay exact decision"); assert.ok(replay);
    assert.equal(retry.disabled, true);
    await act(async () => replay.click());
    assert.equal(sent.length, 2); assert.deepEqual(sent[1], sent[0]);
    selected = { ...selected, row: { ...selected.row, actions: [] } };
    await act(async () => root.render(render()));
    assert.equal(document.querySelector('header button[aria-label="Retry child"]') === null, true);
    await act(async () => replay.click());
    assert.equal(sent.length, 2);
  });
  it("reads exact detail and every immutable log cursor", async () => {
    const cursor = `lc:${"a".repeat(64)}:1`;
    const seen: string[] = [];
    const client = { runDetail: async () => detail(), artifactUrl: (id: string) => `/artifacts/${id}`, runSection: async (_run: string, section: string, token?: string) => {
      seen.push(`${section}:${token ?? "initial"}`);
      const payload = token === undefined ? page(RUN, 0, cursor) : page(RUN, 1);
      return RunDetailSectionResponseSchema.parse({ section: "logs", payload });
    } };
    const snapshot = await readRunLogs(client, selection(), new AbortController().signal);
    assert.deepEqual(seen, ["logs:initial", `logs:${cursor}`]);
    assert.deepEqual(snapshot.logs.notes.map(note => note.noteId), [NOTE, OTHER]);
    const projection = projectRunLogs(snapshot, client);
    assert.equal(projection.timeline.find(stage => stage.id === "first")?.stepId, NOTE);
    assert.deepEqual(projection.steps.map(step => step.entries[0].id), [NOTE]);
  });
  it("requests the first log page together with the run detail", async () => {
    const order: string[] = [];
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const client = { runDetail: async () => { order.push("detail"); await held; return detail(); }, artifactUrl: (id: string) => `/artifacts/${id}`,
      runSection: async () => { order.push("logs"); return RunDetailSectionResponseSchema.parse({ section: "logs", payload: page() }); } };
    const read = readRunLogs(client, selection(), new AbortController().signal);
    assert.deepEqual(order, ["logs", "detail"]);
    release();
    await read;
  });
  it("refuses wrong run/revision/attempt", async () => {
    for (const changed of [detail(selection(OTHER)), { ...detail(), header: { ...detail().header, attempt: 2 } }]) {
      const client = clientFor(path => path.endsWith("/logs") ? { section: "logs", payload: page() } : changed);
      await assert.rejects(() => readRunLogs(client, selection(), new AbortController().signal), /IDENTITY_MISMATCH/);
    }
    const ahead = clientFor(path => path.endsWith("/logs") ? { section: "logs", payload: page() } : { ...detail(), rowRevision: selection().row.rowRevision + 1 });
    await assert.rejects(() => readRunLogs(ahead, selection(), new AbortController().signal), /RUN_DETAIL_REVISION_AHEAD/);
  });
  it("refuses a foreign section and reads valid notes", async () => {
    const client = clientFor(path => path.endsWith("/logs") ? { section: "logs", payload: { ...page(), runId: OTHER, rows: [], notes: [] } } : detail());
    await assert.rejects(() => client.runSection(RUN, "logs"), /RUN_SECTION_IDENTITY_MISMATCH/);
    const valid = clientFor(path => path.endsWith("/logs") ? { section: "logs", payload: page() } : detail());
    assert.equal((await readRunLogs(valid, selection(), new AbortController().signal)).logs.notes.length, 1);
  });
  it("preserves admitted historical span rows while rejecting future attempts and foreign traces", async () => {
    const selected = { ...selection(), row: { ...selection().row, attempt: 2 } };
    const fence = { kind: "transaction-fenced", logId: OTHER, sequence: 1, at: AT, traceId: selected.row.traceId, attempt: 1,
      spanPath: "first/fence", native: { ...nativeOf(RUN, 2), spanPath: "first/fence" }, producer: { nodeId: "first", step: "First", taskId: "ocr/extract-form-page" } };
    const payload = NotePageSchema.parse({ ...page(), rows: [...(page().rows ?? []), fence] });
    const client = clientFor(path => path.endsWith("/logs") ? { section: "logs", payload } : detail(selected));
    assert.equal((await readRunLogs(client, selected, new AbortController().signal)).logs.rows?.length, 2);
    for (const change of [{ attempt: 3 }, { traceId: "zz-090000-0001" }]) {
      const bad = clientFor(path => path.endsWith("/logs") ? { section: "logs", payload: { ...page(), rows: [...(page().rows ?? []), { ...fence, ...change }] } } : detail(selected));
      await assert.rejects(() => readRunLogs(bad, selected, new AbortController().signal), /ROW_IDENTITY_MISMATCH/);
    }
  });
  it("renders the actual served Run-dialog fixture notes with unavailable optional evidence and no invented history", async () => {
    const row = FIXTURE_START_PICKER_DAY_WIRE.queueSurfaces.find(row => row.runId === FIXTURE_IDS.openGateRun); assert.ok(row);
    const client = clientFor(path => {
      const [, , , , runId, section] = path.split("/");
      return section === undefined ? FIXTURE_RUN_DETAILS[runId] : FIXTURE_SECTIONS[runId][section];
    });
    const h = commandBindingFixture();
    await serveRows(h.binding.authority.dayState.rows, client, row.runId);
    await mount(createElement(TipClient, { client, children: createElement(DashboardCommandBindingProvider, { binding: h.binding,
      children: createElement(LogSample, { selection: { row, workflowLabel: "Person Lookup" } }) }) }));
    assert.match(document.body.textContent ?? "", /Searching UCPath directory for Morrow, Bea/);
    assert.doesNotMatch(document.body.textContent ?? "", /Capture availability not supplied/);
    assert.match(document.body.textContent ?? "", /Identity Approval/);
    assert.doesNotMatch(document.body.textContent ?? "", /Identity decision join not supplied/);
    assert.doesNotMatch(document.body.textContent ?? "", /Logs unavailable|Reading the employment record/);
    assert.ok(document.querySelectorAll('section[aria-labelledby]').length > 1);
  });
  it("refuses to append another run's cursor page", () => {
    const cursor = `lc:${"a".repeat(64)}:1`;
    assert.throws(() => appendLogPage(page(RUN, 0, cursor), cursor, page(OTHER, 1)), /cannot append logs/);
  });
  it("serves gate approvals as a pick or a confirm and offers no rejection the gate did not serve", () => {
    const fixtures = identityFixtures(AT, "10833507", "10203262", () => RUN);
    for (const packet of [fixtures.ONE_CLICK, fixtures.CHOOSE, fixtures.NAME_MISMATCH]) {
      const gate = fixtures.gateDetail(packet);
      const option = gate.decision?.options[0];
      if (gate.approvalShape === "choose-a-candidate") assert.equal(option?.input?.kind, "candidate");
      else assert.equal(option?.input, undefined);
      assert.equal(gate.decision?.options.some(candidate => candidate.id === "reject"), false);
    }
  });
  it("sends a paused run's Resume and every card's Cancel run through the queue row's own descriptors", async () => {
    const h = commandBindingFixture();
    const selected = selection();
    const rowActions = [
      { kind: "command", key: "resume", label: "Resume", command: "resume", icon: "resume", intent: "primary", placement: ["footer"], expectedVersion: selected.row.rowRevision },
      { kind: "command", key: "cancel", label: "Cancel run", command: "cancel", icon: "cancel", intent: "danger", placement: ["footer"], expectedVersion: selected.row.rowRevision },
    ] as const;
    const withActions = { ...selected, row: { ...selected.row, actions: rowActions } } as unknown as LogSelection;
    const served = RunDetailWireSchema.parse({ ...detail(withActions), availableSections: ["logs"], decision: projectDecision("paused", [...rowActionOption("resume", "resume", rowActions), ...rowActionOption("cancel-run", "cancel", rowActions)]) });
    const client = clientFor(path => path.endsWith("/logs") ? { section: "logs", payload: page() } : served);
    const sent: string[] = [];
    await serveRows(h.binding.authority.dayState.rows, client, RUN);
    await mount(createElement(TipClient, { client, children: createElement(DashboardCommandBindingProvider, { binding: h.binding,
      children: createElement(LogSample, { selection: withActions, onAction: action => { sent.push(action.key); } }) }) }));
    const button = (label: string) => { const found = [...document.querySelectorAll<HTMLButtonElement>("button")].find(node => node.textContent === label); assert.ok(found, label); return found; };
    await act(async () => button("Resume").click());
    await act(async () => button("Cancel run").click());
    assert.deepEqual(sent, ["resume", "cancel"]);
  });
  it("draws the Duo wait on the running step", async () => {
    const h = commandBindingFixture();
    const selected = { ...selection(), row: QueueSurfaceWireSchema.parse({ ...selection().row, status: "awaiting-approval",
      endedAt: { state: "absent", reason: "still running" }, operatorWait: { state: "present", kind: "duo", system: "ucpath", since: AT } }) };
    const served = RunDetailWireSchema.parse({ ...detail(selected), availableSections: ["logs"] });
    const client = clientFor(path => path.endsWith("/logs") ? { section: "logs", payload: page() } : served);
    await serveRows(h.binding.authority.dayState.rows, client, RUN);
    await mount(createElement(TipClient, { client, children: createElement(DashboardCommandBindingProvider, { binding: h.binding,
      children: createElement(LogSample, { selection: selected }) }) }));
    const text = document.body.textContent ?? "";
    assert.ok(text.indexOf("Authoritative note 0") >= 0);
    assert.ok(text.includes("Approve the Duo push on your phone to sign in to UCPath."), text);
    assert.ok(!text.includes("Approving Duo for"), text);
  });
  it("keeps absent capture capability distinct from a missing or inconsistent resource", async () => {
    const seen: string[] = [];
    const absent = clientFor(path => { seen.push(path); return path.endsWith("/logs") ? { section: "logs", payload: page() } : detail(); });
    await readRunLogs(absent, selection(), new AbortController().signal);
    assert.equal(seen.some(path => path.endsWith("/captures")), false);
    for (const captures of [{ state: "available", artifactCount: 1 }]) {
      const bad = clientFor(path => path.endsWith("/logs") ? { section: "logs", payload: page() } : { ...detail(), captures });
      await assert.rejects(() => readRunLogs(bad, selection(), new AbortController().signal), /RUN_CAPTURE/);
    }
  });
  it("shows an empty log as no actions", async () => {
    const client = clientFor(path => path.endsWith("/logs") ? { section: "logs", payload: { ...page(), rows: [], notes: [] } } : detail());
    const h = commandBindingFixture();
    await serveRows(h.binding.authority.dayState.rows, client, RUN);
    await mount(createElement(TipClient, { client, children: createElement(DashboardCommandBindingProvider, { binding: h.binding,
      children: createElement(LogSample, { selection: selection() }) }) }));
    assert.match(document.body.textContent ?? "", /No actions yet/);
  });
  it("retains supplied notes and locks decision controls when gate/capture authority is omitted", async () => {
    const h = commandBindingFixture();
    const fixtures = identityFixtures(AT, "10833507", "10203262", () => RUN);
    const gate = fixtures.gateDetail(fixtures.CHOOSE);
    const selected = { ...selection(), row: { ...selection().row, rowRevision: RowRevisionSchema.parse(3) } };
    for (const omitted of ["node", "capture"] as const) {
      const open = RunDetailWireSchema.parse({ ...detail(selected), captures: omitted === "capture" ? undefined : detail().captures,
        gate: { state: "open", gateId: NOTE, ...(omitted === "node" ? {} : { nodeId: GATE_NODE }), label: gate.label, openedAt: AT, revision: 1 }, availableSections: ["logs", "identity-gate"] });
      let submissions = 0;
      const client: DashboardClient = { ...h.client, runDetail: async () => open,
        runSection: async (_run, section) => RunDetailSectionResponseSchema.parse(section === "logs" ? { section: "logs", payload: page() }
          : { section: "identity-gate", payload: { state: "available", value: gate } }),
        executeCommand: () => { submissions++; throw new Error("unbound decision"); },
      };
      const scope = { ...h.binding.scope, client };
      const binding: DashboardCommandBinding = { ...h.binding, scope, executor: new CommandExecutor(() => scope), authority: { ...h.binding.authority, epoch: { ...h.binding.authority.epoch, client } } };
      await serveRows(binding.authority.dayState.rows, client, RUN);
      const root = await mount(createElement(TipClient, { client, children: createElement(DashboardCommandBindingProvider, { binding,
        children: createElement(LogSample, { selection: selected }) }) }));
      assert.match(document.body.textContent ?? "", /Authoritative note 0/);
      if (omitted === "node") assert.match(document.body.textContent ?? "", /Identity decision join not supplied/);
      assert.equal(document.querySelector('form[aria-label="Identity Approval"]')?.querySelectorAll("button").length, 0);
      assert.equal(submissions, 0);
      await act(async () => root.unmount()); document.body.replaceChildren();
    }
  });
  it("mounts the served LogSample producer without fictional decision events", async () => {
    const h = commandBindingFixture();
    const client = clientFor(path => path.endsWith("/logs") ? { section: "logs", payload: page() } : detail());
    await serveRows(h.binding.authority.dayState.rows, client, RUN);
    await mount(bound(client, h.binding, selection()));
    assert.match(document.body.textContent ?? "", /Authoritative note 0/);
    assert.doesNotMatch(document.body.textContent ?? "", /Reading the employment record|Termination confirmed|Approve match/);
    assert.doesNotMatch(document.body.textContent ?? "", /cross-source chronology unavailable/);
  });
  it("shows the catalog refusal for client Logs identity failures", async () => {
    const h = commandBindingFixture();
    const malformed = { ...page(), rows: page().rows?.map(row => row.kind === "note"
      ? { ...row, native: undefined, note: { ...row.note, native: undefined } } : row),
      notes: page().notes.map(note => ({ ...note, native: undefined })) };
    const client = clientFor(path => path.endsWith("/logs") ? { section: "logs", payload: malformed } : detail());
    await serveRows(h.binding.authority.dayState.rows, client, RUN);
    await mount(bound(client, h.binding, selection()));
    assert.match(document.body.textContent ?? "", /These logs don't match this run\./u);
    assert.equal([...document.querySelectorAll("button")].some(button => button.textContent === "Retry"), false);
    assert.doesNotMatch(document.body.textContent ?? "", /private native mismatch|Authoritative note/);
  });
  it("shows the catalog refusal for a backend Logs identity failure streamed as a refused panel", async () => {
    const h = commandBindingFixture();
    const { client, reads } = unreadable();
    await serveRows(h.binding.authority.dayState.rows, client, RUN, refused("LOGS_IDENTITY_REFUSED", false));
    await mount(bound(client, h.binding, selection()));
    assert.match(document.body.textContent ?? "", /These logs don't match this run\./u);
    assert.equal([...document.querySelectorAll("button")].some(button => button.textContent === "Retry"), false);
    assert.doesNotMatch(document.body.textContent ?? "", /private native mismatch|Authoritative note/);
    assert.deepEqual(reads, []);
  });
  it("mounts the harness preview beside a refused panel without any client read", async () => {
    const h = commandBindingFixture();
    const { client, reads } = unreadable();
    await serveRows(h.binding.authority.dayState.rows, client, RUN, refused("DASHBOARD_READ_FAILED", true));
    const selected = selection();
    const panel = (preview?: true) => createElement(TipClient, { client,
      children: createElement(DashboardCommandBindingProvider, { binding: h.binding, children: createElement(preview ? LogPreview : LogSample, { selection: selected }) }) });
    const root = await mount(panel());
    assert.match(document.body.textContent ?? "", /Couldn't load logs\./);
    assert.doesNotMatch(document.body.textContent ?? "", /Separation request verified/);
    await act(async () => root.render(panel(true)));
    assert.match(document.body.textContent ?? "", /Separation request verified/);
    assert.doesNotMatch(document.body.textContent ?? "", /Could not load logs|Couldn't load logs|cross-source chronology unavailable/);
    await act(async () => root.render(panel()));
    assert.match(document.body.textContent ?? "", /Couldn't load logs\./);
    assert.doesNotMatch(document.body.textContent ?? "", /Separation request verified/);
    assert.deepEqual(reads, []);
});

it("joins task screenshots by exact bundle, artifact, node, attempt and browser session", () => {
  const sessionId = "20000000-0000-4000-8000-000000000001";
  const initial = page();
  const rows = initial.rows!.map(row => row.kind === "note" ? { ...row, note: { ...row.note, screenshot: { bundleId: NOTE, artifactId: OTHER, sessionId } } } : row);
  const logs = NotePageSchema.parse({ ...initial, rows, notes: rows.flatMap(row => row.kind === "note" ? [row.note] : []) });
  const captures = RunDetailSectionResponseSchema.parse({ section: "captures", payload: { runId: RUN, artifacts: [{
    artifact: { mediaKind: "image", mediaType: "image/png", artifactId: OTHER, sha256: "a".repeat(64), byteLength: 1, sensitivity: "restricted", redaction: "restricted-access", width: 1280, height: 720 },
    origins: [{ bundleId: NOTE, originKind: "operator-request", capturedAt: AT, browserCapture: { nodeId: "first", attempt: 1, sessionId } }],
  }] } });
  const snapshot = { detail: detail(), logs, sections: [captures], actionEvidence: { state: "available" as const, events: [], missingPages: [] }, unavailableEvidence: [] };
  const client = { artifactUrl: (id: string) => `/authority/${id}` };
  const projected = projectRunLogs(snapshot, client);
  assert.equal(projected.steps[0].title, "First");
  const entry = projected.steps[0].entries.find(entry => entry.kind === "decision");
  assert.ok(entry?.kind === "decision");
  assert.deepEqual(entry.decision.screenshots?.map(shot => [shot.src, shot.width, shot.height]), [[`/authority/${OTHER}`, 1280, 720]]);
  for (const patch of [{ bundleId: OTHER }, { artifactId: NOTE }, { sessionId: OTHER }]) {
    const badRows = logs.rows!.map(row => row.kind === "note" ? { ...row, note: { ...row.note, screenshot: { ...row.note.screenshot!, ...patch } } } : row);
    assert.throws(() => projectRunLogs({ ...snapshot, logs: NotePageSchema.parse({ ...logs, rows: badRows, notes: badRows.flatMap(row => row.kind === "note" ? [row.note] : []) }) }, client), /RUN_LOG_SCREENSHOT_IDENTITY_MISMATCH/);
  }
  for (const patch of [{ nodeId: "cross-verify" }, { attempt: 2 }]) {
    const badRows = logs.rows!.map(row => row.kind === "note" ? { ...row, native: { ...row.native!, ...patch }, note: { ...row.note, native: { ...row.note.native!, ...patch } } } : row);
    assert.throws(() => projectRunLogs({ ...snapshot, logs: NotePageSchema.parse({ ...logs, rows: badRows, notes: badRows.flatMap(row => row.kind === "note" ? [row.note] : []) }) }, client), /RUN_LOG_(?:SCREENSHOT|NATIVE)_IDENTITY_MISMATCH/);
  }
  assert.throws(() => projectRunLogs({ ...snapshot, sections: [] }, client), /RUN_LOG_SCREENSHOT_IDENTITY_MISMATCH/);
});
it("preserves a catalogued unmapped-display refusal streamed as a refused panel through the Logs hook", async () => {
  const selected=selection();
  const h=commandBindingFixture();
  const refused={state:'refused' as const,error:WireErrorSchema.parse({state:'error',code:'RUN_LOG_DISPLAY_VALUE_UNMAPPED',message:'Untrusted transport text',retryable:false})};
  await serveRows(h.binding.authority.dayState.rows,h.client,RUN,refused);
  let current:ReturnType<typeof useRunWiring>|undefined;
  function Probe(){current=useRunWiring(h.client,selected,h.binding);return createElement('div',null,current.state==='failed'?current.error:'Loading');}
  await mount(createElement(Probe));
  assert.equal(current?.state,'failed');
  assert.match(document.body.textContent??'',/A saved value has no display text/u);
  assert.doesNotMatch(document.body.textContent??'',/Dashboard data could not be read|Untrusted transport text/u);
});
