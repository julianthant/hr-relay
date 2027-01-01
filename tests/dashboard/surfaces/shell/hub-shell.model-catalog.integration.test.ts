// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, it, vi } from "vitest";
import { createRunJourneyWorld } from "../../../support/helpers/dashboard/run-journey-world.js";

const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);

const panel = () => document.querySelector("#hub-shell-assistant:not([hidden])");
const trigger = () => panel()?.querySelector<HTMLButtonElement>("#hub-model-trigger:enabled");

function observeCatalog() {
  const send = globalThis.fetch;
  const reads: { signal: AbortSignal | null | undefined; status?: number }[] = [];
  const history = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const writes: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(input instanceof Request ? input.url : input);
    if (init?.method === "POST" && ["/api/v1/commands", "/api/v1/assistant/respond", "/api/v1/assistant/turns"].includes(pathname)) writes.push(pathname);
    if (pathname === "/api/v1/assistant/model-preference") await history.promise;
    if (pathname !== "/api/v1/assistant/models") return send(input, init);
    const entry: typeof reads[number] = { signal: init?.signal };
    const held = reads.length < 2;
    reads.push(entry);
    const response = await send(input, init);
    const body = await response.text();
    entry.status = response.status;
    if (held) await release.promise;
    return new Response(body, { status: response.status, headers: response.headers });
  });
  return { reads, history, release, writes };
}

it("reads the model catalog only while the Assistant and window are visible", async () => {
  const relay = await world.open("assistant-models");
  const traffic = observeCatalog();
  let visibility: DocumentVisibilityState = "visible";
  using _visibility = vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  const show = (next: DocumentVisibilityState) => act(async () => {
    visibility = next;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const open = () => relay.press(() => document.querySelector("[data-startup-loading]") ? null : document, /^Assistant$/u);
  const close = () => relay.press(panel, /^Close assistant$/u);
  try {
    await relay.show();
    assert.equal(traffic.reads.length, 0);
    await open();
    await relay.waitFor(panel, "the visible Assistant while it restores chat history");
    assert.equal(traffic.reads.length, 0);
    await act(async () => { traffic.history.resolve(); });
    assert.equal(await relay.waitFor(() => traffic.reads[0]?.status, "the first model catalog response"), 200);
    assert.equal(traffic.reads.length, 1);
    await close();
    assert.equal(traffic.reads[0]?.signal?.aborted, true);
    await show("hidden");
    await show("visible");
    assert.equal(traffic.reads.length, 1);
    await show("hidden");
    await open();
    assert.equal(traffic.reads.length, 1);
    await show("visible");
    assert.equal(await relay.waitFor(() => traffic.reads[1]?.status, "the reopened model catalog response"), 200);
    await show("hidden");
    assert.equal(traffic.reads[1]?.signal?.aborted, true);
    relay.setAssistantCatalog("recovered");
    await show("visible");
    const model = await relay.waitFor(trigger, "the current model menu");
    assert.equal(traffic.reads.length, 3);
    assert.equal(traffic.reads[2]?.status, 200);
    await act(async () => { traffic.release.resolve(); });
    await act(async () => {
      model.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      model.click();
    });
    const shown = [...document.querySelectorAll('[data-menu="model"] [role="menuitemradio"]')];
    assert.deepEqual(shown.map(item => item.textContent), ["GPT-6.1 Terra", "Light", "Medium", "High", "xHigh", "Max"]);
    await show("hidden");
    await show("visible");
    assert.equal(traffic.reads.length, 3);
    assert.deepEqual(traffic.writes, []);
    assert.equal(relay.stored.writeIntents(), 0);
    assert.deepEqual(relay.stored.writeAttempts(), []);
  } finally {
    await act(async () => {
      traffic.history.resolve();
      traffic.release.resolve();
    });
  }
});
