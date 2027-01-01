// @vitest-environment jsdom
import { afterAll,afterEach,it,vi } from "vitest";
import { createProfileFixtureSet } from "../../../../support/helpers/admission-fixture.js";
import assert from "node:assert/strict";
import { act,createElement } from "react";
import { createRoot } from "react-dom/client";
import { DashboardClientProvider } from "../../../../../src/dashboard/state/client-context.js";
import { useEditableSettings } from "../../../../../src/dashboard/surfaces/settings/editor/settings-editor-model.js";
import type { EditableSettingsWire } from "../../../../../src/models/dashboard/settings-editor.js";
import { FixtureCommandBinding } from "../../../../support/helpers/dashboard/command-binding.js";
import { createDashboardClient, createRowStore, type RowStoreWriter } from "../../../../../src/dashboard/client/index.js";
import { StreamRowSchema } from "../../../../../src/models/dashboard/subscription.js";
import { syntheticSettingsAuthority } from "../../../../support/helpers/dashboard/settings-harness.js";

function deliverSettingsRow(rows: RowStoreWriter, document: EditableSettingsWire): void {
  rows.apply([StreamRowSchema.parse({ model: "settings", key: "editable", value: { state: "available", value: document } })]);
}

const profileFixtures = createProfileFixtureSet();
afterAll(() => profileFixtures.close());

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

it.each([
  { navigation: "switching sections", closed: false, requestKey: 0 },
  { navigation: "a stalled readback", closed: false, requestKey: 0, stall: true },
  { navigation: "closing Settings", closed: true, requestKey: 0 },
  { navigation: "closing Settings and changing the dashboard day", closed: true, requestKey: 1 },
])("reads back an unknown save reply after $navigation and frees the command lock", async ({ closed, requestKey, stall }) => {
  const authority = await syntheticSettingsAuthority(profileFixtures.create);
  cleanups.push(authority.close);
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
      const request: unknown = JSON.parse(init.body);
      commands.push(request);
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
  function Harness() {
    controller = useEditableSettings({ actorId: "local-operator", descriptorFingerprint: "d".repeat(64), onSaved, onSaveProblem });
    return null;
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  const render = (view?: string, requestKey = 0) => act(async () => root.render(createElement(DashboardClientProvider, { client,
    children: createElement(FixtureCommandBinding, { actorId: "local-operator", requestKey, feedback, rows, children: view === undefined ? null : createElement(Harness) }) })));
  const label = () => controller?.leaves.find(leaf => leaf.path === "actor.label")?.settingsValue;
  await render("general");
  await vi.waitFor(() => assert.equal(controller?.locked, false));
  let lose!: () => void;
  reply = request => {
    authority.execute(request);
    return new Promise((_, reject) => { lose = () => reject(new Error("lost reply")); });
  };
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
  await vi.waitFor(() => {
    assert.equal(label(), "Sent from General", "the read-back shows the stored write");
    assert.equal(controller?.dirtyCount, 0);
    assert.equal(controller?.locked, false);
  }, { timeout: 5000, interval: 50 });
  reply = request => Promise.resolve(authority.execute(request));
  await act(async () => { controller?.update("actor.label", "Next edit", true); });
  await vi.waitFor(() => {
    assert.equal(commands.length, 2, "the reservation was released, so the next edit reaches Relay");
    assert.equal(label(), "Next edit");
  }, { timeout: 5000, interval: 50 });
});
