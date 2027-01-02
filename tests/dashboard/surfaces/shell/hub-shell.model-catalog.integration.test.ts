// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { ToastProvider, TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { ChatGptAccountContext, createPreviewChatGptAccountPort } from "../../../../src/dashboard/surfaces/settings/general/chatgpt-account-model.js";
import { assistantOpen } from "../../../../src/dashboard/surfaces/shell/assistant-launcher-model.js";
import { HubShell } from "../../../../src/dashboard/surfaces/shell/hub-shell.js";
import { createFixtureBff } from "../../../support/helpers/dashboard/fixture-bff.js";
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

const EFFORTS = ["Light", "Medium", "High", "xHigh", "Max"];

async function mountShell(catalog: string | undefined) {
  assistantOpen.set(false);
  const { app } = createFixtureBff();
  const requests: string[] = [];
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    const { pathname } = new URL(url);
    requests.push(`${init?.method ?? "GET"} ${pathname}`);
    if (pathname !== "/api/v1/assistant/models") return app.request(url, init);
    return catalog === undefined ? new Response(null, { status: 503 }) : Response.json({ models: [{ slug: catalog, displayName: catalog }] });
  } });
  const account = createPreviewChatGptAccountPort();
  await account.signIn({ usePlan: true });
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  await act(async () => root.render(createElement(ChatGptAccountContext.Provider, { value: { ...account, mode: "live" as const },
    children: createElement(DashboardClientProvider, { client,
      children: createElement(TooltipProvider, null, createElement(ToastProvider, null, createElement(HubShell, { settingsOpen: false }))) }) })));
  const menuButton = () => host.querySelector<HTMLButtonElement>("#hub-shell-assistant:not([hidden]) #hub-model-trigger:enabled");
  const count = (request: string) => requests.filter(sent => sent === request).length;
  return { host, menuButton, catalogReads: () => count("GET /api/v1/assistant/models"), preferenceReads: () => count("GET /api/v1/assistant/model-preference"),
    writes: () => requests.filter(sent => sent === "POST /api/v1/commands"),
    async close() {
      await act(async () => root.unmount());
      host.remove();
    } };
}
type Shell = Awaited<ReturnType<typeof mountShell>>;

const settled = (check: () => void) => vi.waitFor(async () => {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  check();
}, { timeout: 10_000 });
const menuItems = () => [...document.querySelectorAll<HTMLElement>('[data-menu="model"] [role="menuitemradio"]')];

async function pickHigh(shell: Shell): Promise<(string | null)[]> {
  await settled(() => assert.ok(shell.menuButton(), "the shell offers its model menu"));
  await act(async () => {
    shell.menuButton()?.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    shell.menuButton()?.click();
  });
  const offered = menuItems().map(item => item.textContent);
  await act(async () => { menuItems().find(item => item.textContent === "High")?.click(); });
  await settled(() => {
    assert.ok(document.querySelector('[data-menu="model"]') === null, "the model menu closes");
    assert.equal(shell.menuButton()?.textContent, "GPT-6.1 SolMedium");
  });
  return offered;
}

it("keeps each shell's model menu and save action its own through hide, reopen and another shell's unmount", async () => {
  const first = await mountShell("gpt-6.1-sol"), second = await mountShell("gpt-6.1-terra");
  const expectOwn = async (shell: Shell, other: Shell, label: string) => {
    const own = shell.preferenceReads(), others = other.preferenceReads();
    assert.deepEqual(await pickHigh(shell), [label, ...EFFORTS]);
    assert.deepEqual([shell.preferenceReads(), other.preferenceReads()], [own + 1, others]);
  };
  try {
    await act(async () => assistantOpen.set(true));
    await settled(() => assert.ok(first.menuButton() && second.menuButton(), "both shells offer a model menu"));
    await expectOwn(first, second, "GPT-6.1 Sol");
    await expectOwn(second, first, "GPT-6.1 Terra");
    await act(async () => assistantOpen.set(false));
    assert.ok(first.menuButton() === null);
    await act(async () => assistantOpen.set(true));
    await expectOwn(first, second, "GPT-6.1 Sol");
    await second.close();
    await expectOwn(first, second, "GPT-6.1 Sol");
    assert.deepEqual([first.catalogReads(), second.catalogReads()], [1, 1]);
    assert.deepEqual([...first.writes(), ...second.writes()], []);
  } finally {
    await act(async () => assistantOpen.set(false));
    await second.close();
    await first.close();
  }
});

it("keeps the model as text in a shell without a catalog beside a shell that has one", async () => {
  const without = await mountShell(undefined), loaded = await mountShell("gpt-6.1-terra");
  try {
    await act(async () => assistantOpen.set(true));
    await settled(() => {
      assert.ok(without.catalogReads() > 0);
      assert.ok(loaded.menuButton(), "the loaded shell offers its model menu");
    });
    assert.equal(without.host.querySelector("#hub-model-text")?.textContent, "GPT-6.1 Sol · Medium");
    assert.ok(without.host.querySelector("#hub-model-trigger") === null);
  } finally {
    await act(async () => assistantOpen.set(false));
    await loaded.close();
    await without.close();
  }
});
