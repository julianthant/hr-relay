// @vitest-environment jsdom
import { afterAll,afterEach,it,vi } from "vitest";
import { createProfileFixtureSet } from "../../../../support/helpers/admission-fixture.js";
import assert from "node:assert/strict";
import { act,createElement,StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { DashboardClient } from "../../../../../src/dashboard/client/index.js";
import { DashboardClientProvider, DashboardCommandBindingProvider } from "../../../../../src/dashboard/state/client-context.js";
import { useEditableSettings } from "../../../../../src/dashboard/surfaces/settings/editor/settings-editor-model.js";
import { EditableSettingsWireSchema,type EditableSettingsWire } from "../../../../../src/models/dashboard/settings-editor.js";
import { createErrorCatalogFailure,formatErrorCatalogFailure } from "../../../../../src/models/failures/error-catalog.js";
import { FixtureCommandBinding } from "../../../../support/helpers/dashboard/command-binding.js";
import { dropKeptResults } from "../../../../../src/dashboard/state/async-resource.js";
import { createDashboardClient, createRowStore, type RowStoreWriter } from "../../../../../src/dashboard/client/index.js";
import { ProtectedSettingsCommandRequestSchema } from "../../../../../src/rules/commands/commands.js";
import { StreamRowSchema } from "../../../../../src/models/dashboard/subscription.js";
import { syntheticSettingsAuthority } from "../../../../support/helpers/dashboard/settings-harness.js";
import { useWorkspaceCatalog } from "../../../../../src/dashboard/app/workspace-catalog-model.js";
import { useWorkspaceScope } from "../../../../../src/dashboard/app/workspace-command-scope-model.js";
import { useWorkspaceDay } from "../../../../../src/dashboard/app/workspace-day-model.js";
import { MOCK_WORKFLOW_COMPOSITION } from "../../../../support/helpers/dashboard/mock-world/workflow-composition.js";
import { FIXTURE_BOOTSTRAP } from "../../../../support/fixtures/dashboard/fixture-bootstrap.js";

function deliverSettingsRow(rows: RowStoreWriter, document: EditableSettingsWire): void {
  rows.apply([StreamRowSchema.parse({ model: "settings", key: "editable", value: { state: "available", value: document } })]);
}

const profileFixtures = createProfileFixtureSet();
afterAll(() => profileFixtures.close());

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function setup() {
  const authority = await syntheticSettingsAuthority(profileFixtures.create); cleanups.push(authority.close);
  const initial = authority.read();
  authority.apply({ "actor.label": { set: "Newer saved values" } });
  const newer = authority.read();
  let read = () => Promise.resolve(newer);
  const writes: unknown[] = [];
  const problems: string[] = [];
  const client = { editableSettings: () => read(),
    executeCommand: (request: unknown) => { writes.push(request); throw new Error("unexpected write"); } } as unknown as DashboardClient;
  const rows = createRowStore();
  let controller: ReturnType<typeof useEditableSettings> | undefined;
  function Harness({ actorId, descriptorFingerprint }: { actorId: string; descriptorFingerprint: string }) {
    controller = useEditableSettings({ actorId, descriptorFingerprint, onSaveProblem: problem => problems.push(problem.title) });
    return null;
  }
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  cleanups.push(() => { act(() => root.unmount()); host.remove(); });
  const render = async (currentClient = client, actorId = "local-operator", descriptorFingerprint = "d".repeat(64), requestKey = 0) => {
    await act(async () => root.render(createElement(DashboardClientProvider, { client: currentClient,
      children: createElement(FixtureCommandBinding, { actorId, requestKey, rows,
        children: createElement(Harness, { actorId, descriptorFingerprint }) }) })));
  };
  let active: ReturnType<typeof useWorkspaceScope>["binding"] | undefined;
  function Workspace({ epoch }: { epoch: { client: DashboardClient; bootstrap: typeof FIXTURE_BOOTSTRAP; profileTarget: { profileId: string; epoch: number } } }) {
    const { bootstrap, profileTarget } = epoch;
    const catalog = useWorkspaceCatalog(bootstrap, () => ({ ...MOCK_WORKFLOW_COMPOSITION([]), servedDay: false }));
    const route = { start: false };
    const actorId = bootstrap.actor.id;
    const authority = { epoch, profileTarget, route, catalog: catalog.workflowCatalog, workflowId: "" };
    const dayView = useWorkspaceDay(epoch, route, catalog);
    const { binding } = useWorkspaceScope({ authority, actorId, dayView, toast: () => "" });
    active = binding;
    const children = createElement(Harness, { actorId, descriptorFingerprint: bootstrap.descriptorHash });
    return createElement(DashboardCommandBindingProvider, { binding, children });
  }
  const workspace = async (currentClient: DashboardClient, profileId: string, revision: number) => {
    const epoch = Object.freeze({ client: currentClient, bootstrap: structuredClone(FIXTURE_BOOTSTRAP), profileTarget: { profileId, epoch: revision } });
    await act(async () => root.render(createElement(DashboardClientProvider, { client: currentClient, children: createElement(Workspace, { epoch }) })));
  };
  await render();
  return { binding: () => {
    assert.ok(active);
    return active;
  }, workspace, problems, authority, initial, newer, client, writes, render, deliver: () => deliverSettingsRow(rows, authority.read()),
    controller: () => { assert.ok(controller); return controller; },
    setRead(value: typeof read) { read = value; } };
}

for (const replacement of ["client", "actor", "descriptor"] as const) {
  it(`requires new ${replacement} reads before ordinary, protected, or relocation writes and ignores old replies`, async () => {
    const h = await setup();
    await act(async () => {
      h.controller().update("actor.label", "Retained ordinary draft");
      h.controller().protectedEditor.update("ucpathUserId", "Retained credential draft");
    });
    const draft = structuredClone(h.controller().draft);
    assert.equal(h.controller().protectedEditor.dirtyCount, 1);
    let settleOld: ((value: EditableSettingsWire) => void) | undefined;
    h.setRead(() => new Promise(resolve => { settleOld = resolve; }));
    await act(async () => h.controller().reload());
    let settleNew: ((value: EditableSettingsWire) => void) | undefined;
    h.setRead(() => new Promise(resolve => { settleNew = resolve; }));
    await h.render(replacement === "client" ? { ...h.client } : h.client,
      replacement === "actor" ? "other-operator" : "local-operator", replacement === "descriptor" ? "e".repeat(64) : "d".repeat(64));
    assert.equal(h.controller().locked, true); assert.equal(h.controller().protectedEditor.locked, true);
    assert.deepEqual(h.writes, []);
    assert.ok(settleNew);
    await act(async () => { settleNew?.(h.initial); });
    assert.equal(h.controller().locked, false); assert.equal(h.controller().protectedEditor.locked, false);
    assert.ok(settleOld);
    await act(async () => settleOld?.(h.newer));
    const editor = h.controller().editor; assert.ok(editor.state === "loaded");
    assert.equal(editor.document.revision, h.initial.revision);
    assert.deepEqual(h.controller().draft, draft);
    assert.deepEqual(h.controller().protectedEditor.draft, {});
    assert.deepEqual(h.writes, []);
  });
}

for (const problem of ["rollback", "divergent-fingerprint", "divergent-values", "divergent-protected"] as const) {
  it(`retains verified values and blocks writes after same-authority ${problem}`, async () => {
    const h = await setup();
    let next = h.initial;
    if (problem === "divergent-fingerprint") {
      const hash = "e".repeat(64);
      next = EditableSettingsWireSchema.parse({ ...h.newer, settingsFingerprint: hash, runtimeStatus: { state: "current", identity: {
        ...(h.newer.runtimeStatus.state === "current" ? h.newer.runtimeStatus.identity : h.newer.runtimeStatus.persisted), settingsFingerprint: hash } } });
    } else if (problem === "divergent-values") {
      next = EditableSettingsWireSchema.parse({ ...h.newer, sections: h.newer.sections.map(section => ({ ...section, leaves: section.leaves.map(leaf => leaf.path === "actor.label"
        ? { ...leaf, settingsValue: "Divergent values", effectiveValue: "Divergent values", activeValue: "Divergent values" } : leaf) })) });
    } else if (problem === "divergent-protected") {
      assert.ok(h.newer.protectedSettings.state === "available");
      next = EditableSettingsWireSchema.parse({ ...h.newer, protectedSettings: { ...h.newer.protectedSettings,
        entries: { ...h.newer.protectedSettings.entries, ucpathUserId: { value: "Different credential", valueId: "11111111-1111-4111-8111-111111111111", updatedAt: "2026-09-13T12:00:00.000Z" } },
        readback: { ...h.newer.protectedSettings.readback, entries: { ...h.newer.protectedSettings.readback.entries,
          ucpathUserId: { present: true, valueId: "11111111-1111-4111-8111-111111111111", updatedAt: "2026-09-13T12:00:00.000Z" } } } } });
    }
    h.setRead(() => Promise.resolve(next));
    await act(async () => h.controller().reload());
    assert.ok(h.controller().readProblem);
    assert.equal(h.controller().readProblem, formatErrorCatalogFailure(createErrorCatalogFailure("SETTINGS_REFRESH_UNAVAILABLE", {})).text);
    assert.equal(h.controller().locked, true); assert.equal(h.controller().protectedEditor.locked, true);
    const editor = h.controller().editor; assert.ok(editor.state === "loaded"); assert.deepEqual(editor.document, h.newer);
    assert.deepEqual(h.writes, []);
  });
}

it.each(["client", "epoch"])("drops both pencil and autosave drafts on direct same-profile %s replacement", async replacement => {
  const h = await setup();
  const owner = crypto.randomUUID();
  await h.workspace(h.client, owner, 1);
  const control = () => h.controller().protectedEditor;
  await act(async () => {
    control().update("ucpathUserId", "synthetic-user");
    control().update("ucpathPassword", "synthetic-password", true);
  });
  assert.equal(control().dirtyCount, 2);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  cleanups.push(() => { vi.useRealTimers(); });
  await h.workspace(replacement === "client" ? { ...h.client } : h.client, owner, replacement === "client" ? 1 : 2);
  await act(async () => vi.advanceTimersByTimeAsync(1201));
  assert.deepEqual(control().draft, {});
  assert.equal(control().dirtyCount, 0);
  assert.deepEqual(h.writes, []);
});

it("reads back an unknown protected save across actor replacement without resending it", async () => {
  const h = await setup();
  const control = () => h.controller().protectedEditor;
  const value = "https://example.test/saved-roster";
  const applied: string[] = [];
  const client = { ...h.client, executeCommand: (request: unknown) => {
    h.writes.push(request);
    applied.push(h.authority.execute(request).state);
    throw new Error("reply lost after save");
  } };
  const owner = crypto.randomUUID();
  const other = crypto.randomUUID();
  await h.workspace(client, owner, 1);
  await act(async () => {
    control().update("sharepointOnboardingRosterUrl", value);
    control().update("ucpathUserId", "other-unsent-draft");
  });
  const started = Promise.withResolvers<void>();
  const readback = Promise.withResolvers<EditableSettingsWire>();
  h.setRead(() => {
    started.resolve();
    return readback.promise;
  });
  await act(async () => control().submit("sharepointOnboardingRosterUrl"));
  await started.promise;
  assert.equal(control().save.state, "unconfirmed");
  assert.deepEqual(applied, ["applied"]);
  assert.equal(h.writes.length, 1);
  assert.equal(control().dirtyCount, 2);
  assert.deepEqual(control().draft.sharepointOnboardingRosterUrl, { kind: "set", raw: value });
  h.setRead(async () => h.newer);
  await h.workspace(client, other, 2);
  const held = () => {
    assert.equal(control().save.state, "unconfirmed");
    assert.equal(control().locked, true);
    assert.deepEqual(control().draft, {});
    assert.equal(control().verification?.retry, undefined);
    assert.equal(h.writes.length, 1);
  };
  held();
  await act(async () => readback.resolve(h.authority.read()));
  await act(async () => h.controller().reload());
  held();
  await h.workspace({ ...client }, owner, 3);
  held();
  const fresh = Promise.withResolvers<EditableSettingsWire>();
  let reads = 0;
  h.setRead(async () => ++reads === 1 ? h.newer : fresh.promise);
  await h.workspace(client, owner, 1);
  await vi.waitFor(() => assert.equal(reads, 2));
  assert.equal(control().locked, true);
  await act(async () => fresh.resolve(h.authority.read()));
  held();
  const editor = h.controller().editor;
  assert.ok(editor.state === "loaded");
  assert.ok(editor.document.protectedSettings.state === "available");
  assert.equal(editor.document.protectedSettings.entries.sharepointOnboardingRosterUrl?.value, value);
  assert.equal(control().dirtyCount, 0);
  h.setRead(async () => h.authority.read());
  await act(async () => h.controller().reload());
  held();
  assert.deepEqual(h.problems, []);
  assert.equal(h.writes.length, 1);
  assert.equal("retry" in control(), false, "the protected editor offers no replay action");
});

it("hides old authority and keeps only ordinary drafts while blocking writes when replacement reads fail", async () => {
  const h = await setup();
  await act(async () => {
    h.controller().update("actor.label", "Retained ordinary draft");
    h.controller().protectedEditor.update("ucpathUserId", "Retained protected draft");
  });
  const draft = structuredClone(h.controller().draft);
  assert.equal(h.controller().protectedEditor.dirtyCount, 1);
  h.setRead(() => Promise.reject(new Error("replacement unavailable")));
  await h.render({ ...h.client });
  assert.equal(h.controller().locked, true); assert.equal(h.controller().protectedEditor.locked, true);
  const editor = h.controller().editor; assert.equal(editor.state, "failed");
  assert.deepEqual(h.controller().draft, draft);
  assert.deepEqual(h.controller().protectedEditor.draft, {});
  assert.deepEqual(h.writes, []);
});

it("refuses protected revision rollback independently of an unchanged ordinary revision", async () => {
  const h = await setup();
  h.authority.protectedApply({ sharepointOnboardingRosterUrl: { set: "https://example.test/current-credential" } });
  const current = h.authority.read();
  assert.equal(current.revision, h.newer.revision);
  h.setRead(() => Promise.resolve(current));
  await act(async () => h.controller().reload());
  assert.equal(h.controller().locked, false);
  h.setRead(() => Promise.resolve(h.newer));
  await act(async () => h.controller().reload());
  assert.equal(h.controller().locked, true); assert.equal(h.controller().protectedEditor.locked, true);
  const editor = h.controller().editor; assert.ok(editor.state === "loaded"); assert.deepEqual(editor.document, current);
  assert.deepEqual(h.writes, []);
});

it("reopens from the exact verified document while sharing a pending refresh and keeps writes locked until it settles", async () => {
  const authority = await syntheticSettingsAuthority(profileFixtures.create); cleanups.push(authority.close);
  const original = authority.read();
  const held = Promise.withResolvers<EditableSettingsWire>();
  let calls = 0;
  const client = { editableSettings: () => ++calls === 1 ? Promise.resolve(original) : held.promise,
    } as unknown as DashboardClient;
  let controller: ReturnType<typeof useEditableSettings> | undefined;
  const seen: ReturnType<typeof useEditableSettings>["editor"][] = [];
  function Probe() { controller = useEditableSettings({ actorId: "local-operator", descriptorFingerprint: "d".repeat(64) }); seen.push(controller.editor); return null; }
  const host = document.createElement("div"), root = createRoot(host);
  cleanups.push(() => { act(() => root.unmount()); });
  const render = async (open: boolean) => { await act(async () => root.render(createElement(DashboardClientProvider, { client, children: createElement(FixtureCommandBinding, { actorId: "local-operator", children: open ? createElement(Probe) : null }) }))); };
  await render(true); const verified = controller?.editor; assert.ok(verified?.state === "loaded");
  await render(false); seen.length = 0; await render(true);
  assert.equal(calls, 2); assert.ok(seen.every(state => state.state === "loaded" && state.document === verified.document));
  assert.ok(controller); assert.equal(controller.locked, false);
  await act(async () => controller?.reload()); assert.equal(calls, 2);
  await act(async () => held.resolve(original)); assert.equal(controller.locked, false);
});

it("keeps the edit and shows the newly served value when a held re-read lands", async () => {
  const h = await setup();
  let release: (() => void) | undefined;
  h.setRead(() => new Promise(resolve => { release = () => resolve(h.newer); }));
  await act(async () => h.controller().reload());
  assert.equal(h.controller().refreshing, true);
  assert.equal(h.controller().locked, false);
  await act(async () => h.controller().update("preferences.theme", "light"));
  await act(async () => { release?.(); });
  assert.deepEqual(h.controller().draft["preferences.theme"], { kind: "set", raw: "light" });
  assert.equal(h.controller().leaves.find(leaf => leaf.path === "actor.label")?.effectiveValue, "Newer saved values");
});

for (const outcome of ["success", "failure"] as const) it(`settles editable and relocation ${outcome} after the production StrictMode effect replay`, async () => {
  const authority = await syntheticSettingsAuthority(profileFixtures.create); cleanups.push(authority.close);
  const client = { editableSettings: () => outcome === "success" ? Promise.resolve(authority.read()) : Promise.reject(new Error("synthetic editable unavailable")) } as unknown as DashboardClient;
  let state: ReturnType<typeof useEditableSettings> | undefined;
  function Probe() { state = useEditableSettings({ actorId: "local-operator", descriptorFingerprint: "d".repeat(64) }); return null; }
  const root = createRoot(document.createElement("div")); cleanups.push(() => { act(() => root.unmount()); });
  await act(async () => root.render(createElement(StrictMode, { children: createElement(DashboardClientProvider, { client, children: createElement(FixtureCommandBinding, { actorId: "local-operator", children: createElement(Probe) }) }) })));
  assert.equal(state?.editor.state, outcome === "success" ? "loaded" : "failed");
  if (state?.editor.state === "failed") assert.equal(state.editor.message, formatErrorCatalogFailure(createErrorCatalogFailure("SETTINGS_INITIAL_READ_UNAVAILABLE", {})).text);
});

it("does not let an older refresh poison a newer authoritative command readback", async () => {
  const h = await setup();
  await h.render({ ...h.client, executeCommand: (request: unknown) => { const result = h.authority.execute(request); h.deliver(); return Promise.resolve(result); } });
  const old = Promise.withResolvers<EditableSettingsWire>(); let reads = 0;
  h.setRead(() => ++reads === 1 ? old.promise : Promise.resolve(h.authority.read()));
  await act(async () => h.controller().update("actor.label", "New authoritative value"));
  await act(async () => { h.controller().submit(); h.controller().reload(); });
  assert.equal(h.controller().dirtyCount, 0); assert.equal(h.controller().readProblem, undefined);
  await act(async () => old.resolve(h.newer));
  assert.equal(h.controller().readProblem, undefined); assert.equal(h.controller().locked, false);
  const editor = h.controller().editor; assert.ok(editor.state === "loaded"); assert.equal(editor.document.revision, h.authority.read().revision);
});

it("switching sections reads settings once; a stream reset reads again", async () => {
  const authority = await syntheticSettingsAuthority(profileFixtures.create); cleanups.push(authority.close);
  const first = authority.read();
  authority.apply({ "actor.label": { set: "Fresher saved values" } });
  const fresh = authority.read();
  let calls = 0;
  let read = () => { calls += 1; return Promise.resolve(first); };
  const client = { editableSettings: () => read(), executeCommand: () => { throw new Error("unexpected write"); } } as unknown as DashboardClient;
  let controller: ReturnType<typeof useEditableSettings> | undefined;
  function Harness() { controller = useEditableSettings({ actorId: "local-operator", descriptorFingerprint: "d".repeat(64) }); return null; }
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  cleanups.push(() => { act(() => root.unmount()); host.remove(); });
  const render = () => act(async () => root.render(createElement(DashboardClientProvider, { client,
    children: createElement(FixtureCommandBinding, { actorId: "local-operator", requestKey: 0, children: createElement(Harness) }) })));
  await render();
  await vi.waitFor(() => assert.equal(controller?.locked, false));
  assert.equal(calls, 1);
  await render(); await render();
  assert.equal(calls, 1, "re-rendering for another section makes no request");
  let settle!: (value: EditableSettingsWire) => void;
  read = () => new Promise(resolve => { calls += 1; settle = resolve; });
  await act(async () => { dropKeptResults(client); });
  assert.equal(controller?.locked, true, "a kept document decides nothing");
  assert.notEqual(controller?.editor.state === "loaded" ? controller.editor.document : undefined, first, "nothing read before a stream reset shows after it");
  await act(async () => { settle(fresh); });
  await vi.waitFor(() => assert.equal(controller?.locked, false));
  assert.equal(controller?.editor.state === "loaded" ? controller.editor.document.revision : undefined, fresh.revision);
  assert.equal(calls, 2);
});

it("closing Settings mid-read retires that visit's read: a reopen reads again and settles only on its own reply", async () => {
  const authority = await syntheticSettingsAuthority(profileFixtures.create); cleanups.push(authority.close);
  const closed = authority.read();
  authority.apply({ "actor.label": { set: "Reopened read" } });
  const reopened = authority.read();
  const settles: ((value: EditableSettingsWire) => void)[] = [];
  const client = { editableSettings: () => new Promise<EditableSettingsWire>(resolve => { settles.push(resolve); }), executeCommand: () => { throw new Error("unexpected write"); } } as unknown as DashboardClient;
  let controller: ReturnType<typeof useEditableSettings> | undefined;
  function Harness() { controller = useEditableSettings({ actorId: "local-operator", descriptorFingerprint: "d".repeat(64) }); return null; }
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  cleanups.push(() => { act(() => root.unmount()); host.remove(); });
  const render = (open: boolean) => act(async () => root.render(createElement(DashboardClientProvider, { client,
    children: createElement(FixtureCommandBinding, { actorId: "local-operator", requestKey: 0, children: open ? createElement(Harness) : null }) })));
  await render(true);
  assert.equal(settles.length, 1);
  await render(false);
  await render(true);
  assert.equal(settles.length, 2, "the reopened Settings reads again instead of reusing the closed visit's read");
  await act(async () => { settles[0](closed); });
  assert.equal(controller?.locked, true, "the closed visit's reply unlocks nothing");
  assert.notEqual(controller?.editor.state === "loaded" ? controller.editor.document.revision : undefined, closed.revision);
  await act(async () => { settles[1](reopened); });
  await vi.waitFor(() => assert.equal(controller?.locked, false));
  assert.equal(controller?.editor.state === "loaded" ? controller.editor.document.revision : undefined, reopened.revision);
});

it.each([
  { navigation: "switching sections", closed: false, requestKey: 0 },
  { navigation: "a stalled readback", closed: false, requestKey: 0, stall: true },
  { navigation: "closing Settings", closed: true, requestKey: 0 },
  { navigation: "closing Settings and changing the dashboard day", closed: true, requestKey: 1 },
])("reads back an unknown save reply after $navigation and frees the command lock", async ({ closed, requestKey, stall }) => {
  const authority = await syntheticSettingsAuthority(profileFixtures.create); cleanups.push(authority.close);
  const commands: unknown[] = [];
  const rows = createRowStore();
  let reads = 0, aborts = 0;
  let stallNext = false;
  let reply: (request: unknown) => Promise<unknown> = request => Promise.resolve(authority.execute(request));
  const client = createDashboardClient({ baseUrl: "http://127.0.0.1:43210", fetchImpl: async (url, init) => {
    if (url.endsWith("/settings/editable")) {
      reads += 1;
      if (stallNext) {
        stallNext = false;
        init?.signal?.addEventListener("abort", () => { aborts++; }, { once: true });
        return new Promise<Response>(() => undefined);
      }
      return new Response(JSON.stringify(authority.read()), { status: 200 });
    }
    if (url.endsWith("/commands") && typeof init?.body === "string") {
      const request: unknown = JSON.parse(init.body); commands.push(request);
      const result = await reply(request);
      deliverSettingsRow(rows, authority.read());
      return new Response(JSON.stringify(result), { status: 200 });
    }
    throw new Error("unexpected-settings-test-request");
  } });
  const feedback = vi.fn();
  const onSaved = vi.fn();
  const onSaveProblem = vi.fn();
  let controller: ReturnType<typeof useEditableSettings> | undefined;
  function Harness() { controller = useEditableSettings({ actorId: "local-operator", descriptorFingerprint: "d".repeat(64), onSaved, onSaveProblem }); return null; }
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  cleanups.push(() => { act(() => root.unmount()); host.remove(); });
  const render = (view?: string, requestKey = 0) => act(async () => root.render(createElement(DashboardClientProvider, { client,
    children: createElement(FixtureCommandBinding, { actorId: "local-operator", requestKey, feedback, rows, children: view === undefined ? null : createElement(Harness) }) })));
  const label = () => controller?.leaves.find(leaf => leaf.path === "actor.label")?.settingsValue;
  await render("general");
  await vi.waitFor(() => assert.equal(controller?.locked, false));
  let lose!: () => void;
  reply = request => { authority.execute(request); return new Promise((_, reject) => { lose = () => reject(new Error("lost reply")); }); };
  await act(async () => { controller?.update("actor.label", "Sent from General"); });
  await act(async () => { controller?.submit(); });
  await vi.waitFor(() => assert.equal(commands.length, 1));
  await render(closed ? undefined : "paths", requestKey);
  const readsBeforeReply = reads;
  if (stall) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      stallNext = true;
      await act(async () => { lose(); });
      await act(async () => { await vi.advanceTimersByTimeAsync(3400); });
      assert.equal(aborts, 1);
    } finally { vi.useRealTimers(); }
  } else await act(async () => { lose(); });
  if (closed) {
    await vi.waitFor(() => assert.equal(reads, readsBeforeReply + 1, "the unknown reply started a readback while Settings was closed"), { timeout: 5000, interval: 50 });
    assert.equal(feedback.mock.calls.length, 0);
    assert.equal(onSaved.mock.calls.length, 0);
    assert.equal(onSaveProblem.mock.calls.length, 0);
    await render("general", requestKey);
  }
  await vi.waitFor(() => { assert.equal(label(), "Sent from General", "the read-back shows the stored write"); assert.equal(controller?.dirtyCount, 0); assert.equal(controller?.locked, false); }, { timeout: 5000, interval: 50 });
  reply = request => Promise.resolve(authority.execute(request));
  await act(async () => { controller?.update("actor.label", "Next edit", true); });
  await vi.waitFor(() => {
    assert.equal(commands.length, 2, "the reservation was released, so the next edit reaches Relay");
    assert.equal(label(), "Next edit");
  }, { timeout: 5000, interval: 50 });
});

it.each(["failed", "unchanged", "missing", "mismatch", "identical", "skipped", "lost", "applied", "epoch", "refused", "away"] as const)(
  "checks a late protected reply against fresh owner evidence when the read is %s", async problem => {
  const h = await setup();
  const owner = crypto.randomUUID();
  const reply = Promise.withResolvers<void>();
  const control = () => h.controller().protectedEditor;
  const client = { ...h.client, executeCommand: async (request: unknown) => {
    h.writes.push(request);
    if (problem === "refused" || problem === "away") {
      await reply.promise;
      const { commandId } = ProtectedSettingsCommandRequestSchema.parse(request);
      return { state: "rejected" as const, commandId, code: "not-editable" as const, message: "Cannot save" };
    }
    const result = problem === "identical" || problem === "mismatch"
      ? h.authority.protectedApply({ ucpathUserId: { set: problem === "identical" ? "synthetic-original" : "synthetic-competitor" } })
      : h.authority.execute(request);
    assert.equal(result.state, "applied");
    await reply.promise;
    if (problem === "applied" || problem === "epoch") return result;
    throw new Error("lost after replacement");
  } };
  await h.workspace(client, owner, 1);
  await act(async () => control().update("ucpathUserId", "synthetic-original"));
  await act(async () => control().submit());
  const { executor } = h.binding();
  const original = executor.retainedAttempts()[0];
  assert.ok(original && original.state === "pending");
  const id = original.request.commandId;
  assert.equal(h.writes.length, 1);
  if (problem === "skipped") h.authority.protectedApply({ ucpathUserId: { set: "synthetic-original" } });
  const saved = h.authority.read();
  await h.workspace(client, problem === "epoch" ? owner : crypto.randomUUID(), 2);
  assert.equal(control().locked, true);
  assert.deepEqual(control().draft, {});
  const replacement = h.controller().editor;
  assert.ok(replacement.state === "loaded" && replacement.document.protectedSettings.state === "unknown");
  if (problem === "away") await act(async () => reply.resolve());
  if (problem !== "epoch") await h.workspace(client, owner, 1);
  assert.ok(h.binding().scope.authority !== original.scope.authority);
  if (problem === "refused" || problem === "away" || problem === "epoch") {
    await act(async () => reply.resolve());
    const after = executor.retainedAttempts().find(item => item.request === original.request);
    assert.equal(after?.outcome?.commandId, id);
    assert.equal(control().concealed, problem === "epoch");
    assert.equal(after?.outcome?.kind, problem === "epoch" ? "uncertain" : "refused");
    assert.equal(control().locked, problem === "epoch");
    assert.equal(control().save.state, problem === "epoch" ? "unconfirmed" : "idle");
    assert.deepEqual(control().draft, {});
    assert.equal(control().verification?.retry, undefined);
    assert.equal(executor.resolve(id, true, h.binding().scope, saved), undefined);
    assert.equal(h.writes.length, 1);
    return;
  }
  const before = h.controller().editor;
  assert.ok(before.state === "loaded");
  assert.deepEqual(before.document, h.newer);
  assert.equal(control().locked, true);
  assert.equal(control().verification?.retry, undefined);
  let checks = 0;
  h.setRead(async () => {
    checks++;
    if (problem === "failed" || problem === "applied") throw new Error("unavailable");
    if (problem === "unchanged") return h.newer;
    if (problem === "missing") return EditableSettingsWireSchema.parse({ ...saved, protectedSettings: {
      state: "unknown", rows: saved.protectedSettings.rows, reason: "credential-store-unavailable" } });
    return saved;
  });
  await act(async () => reply.resolve());
  await vi.waitFor(() => assert.equal(checks, 1));
  const retained = () => executor.retainedAttempts().find(item => item.request === original.request);
  assert.equal(retained()?.outcome?.commandId, id);
  assert.equal(retained()?.outcome?.kind, "uncertain");
  assert.equal(control().locked, true);
  assert.equal(control().save.state, "unconfirmed");
  assert.deepEqual(h.problems, []);
  h.setRead(async () => {
    checks++;
    return saved;
  });
  if (problem === "applied") {
    const retry = control().verification?.retry;
    assert.ok(retry);
    await act(async () => retry());
    assert.equal(checks, 2);
    assert.equal(retained()?.outcome?.kind, "confirmed");
    assert.equal(control().locked, false);
    const editor = h.controller().editor;
    assert.ok(editor.state === "loaded");
    assert.deepEqual(editor.document, saved);
  } else {
    assert.equal(control().verification?.retry, undefined);
    const { scope } = h.binding();
    assert.equal(executor.resolve(id, true, scope, saved), undefined);
    assert.equal(executor.resolve(id, false, scope, saved), undefined);
    await act(async () => h.controller().reload());
    assert.equal(control().locked, true);
    assert.equal(retained()?.outcome?.kind, "uncertain");
  }
  assert.equal(h.writes.length, 1);
  assert.equal(control().dirtyCount, 0);
});

it.each(["identical", "skipped", "unavailable", "mismatch", "stale"] as const)(
  "holds a same-owner lost save when the read is %s", async problem => {
  const h = await setup();
  const client = { ...h.client, executeCommand: async (request: unknown) => {
    h.writes.push(request);
    const competitor = h.authority.protectedApply({ ucpathUserId: { set: problem === "mismatch" ? "another-user" : "synthetic-user" } });
    assert.equal(competitor.state, "applied");
    if (problem === "skipped") h.authority.protectedApply({ ucpathUserId: { set: "synthetic-user" } });
    throw new Error("lost");
  } };
  await h.workspace(client, crypto.randomUUID(), 1);
  const { executor, scope } = h.binding();
  const control = () => h.controller().protectedEditor;
  let reads = 0;
  h.setRead(async () => {
    reads++;
    if (problem === "unavailable") throw new Error("unavailable");
    return problem === "stale" ? h.newer : h.authority.read();
  });
  await act(async () => control().update("ucpathUserId", "synthetic-user"));
  await act(async () => control().submit());
  await vi.waitFor(() => assert.equal(reads, 1));
  const attempt = executor.retainedAttempts()[0];
  assert.ok(attempt && attempt.outcome?.kind === "uncertain");
  assert.equal(executor.resolve(attempt.request.commandId, true, scope, h.authority.read()), undefined);
  assert.equal(executor.resolve(attempt.request.commandId, false, scope), undefined);
  assert.equal(control().verification?.retry, undefined);
  assert.equal(control().locked, true);
  assert.equal(control().save.state, "unconfirmed");
  assert.equal(h.writes.length, 1);
});

it.each([true, false])("requires the exact protected command identity for a refusal with matching ID %s", async matches => {
  const h = await setup();
  const client = { ...h.client, executeCommand: async (request: unknown) => {
    h.writes.push(request);
    const commandId = matches ? ProtectedSettingsCommandRequestSchema.parse(request).commandId : crypto.randomUUID();
    return { state: "rejected" as const, commandId, code: "not-editable" as const, message: "Cannot save" };
  } };
  await h.workspace(client, crypto.randomUUID(), 1);
  const control = () => h.controller().protectedEditor;
  await act(async () => control().update("ucpathUserId", "synthetic-user"));
  await act(async () => control().submit());
  const attempt = h.binding().executor.retainedAttempts()[0];
  assert.ok(attempt && attempt.state === "settled");
  assert.equal(attempt.outcome?.commandId, ProtectedSettingsCommandRequestSchema.parse(h.writes[0]).commandId);
  assert.equal(attempt.outcome?.kind, matches ? "refused" : "uncertain");
  assert.equal(control().locked, !matches);
  assert.equal(control().verification?.retry, undefined);
  assert.deepEqual(h.problems, matches ? ["Credentials not saved, your draft is kept"] : []);
  assert.equal(h.writes.length, 1);
});
