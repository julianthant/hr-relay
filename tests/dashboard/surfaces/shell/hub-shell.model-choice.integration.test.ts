// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, it, vi } from "vitest";
import { AssistantModelPreferenceViewSchema } from "../../../../src/models/dashboard/assistant.js";
import { AssistantModelPreferenceCommandRequestSchema, CommandResultSchema } from "../../../../src/rules/commands/commands.js";
import { createRunJourneyWorld } from "../../../support/helpers/dashboard/run-journey-world.js";

const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);

const panel = () => document.querySelector("#hub-shell-assistant:not([hidden])");
const trigger = () => panel()?.querySelector<HTMLButtonElement>("#hub-model-trigger:enabled");

async function openModels(button: HTMLButtonElement) {
  await act(async () => {
    button.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    button.click();
  });
  return [...document.querySelectorAll<HTMLElement>('[data-menu="model"] [role="menuitemradio"]')];
}

function observeModelTraffic() {
  const requests: RequestInit["body"][] = [];
  const replies: Response[] = [];
  const preferences: Response[] = [];
  let catalog: { status?: number };
  let saving = false;
  const turns: string[] = [];
  const send = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(input instanceof Request ? input.url : input);
    const command = pathname === "/api/v1/commands" && init?.method === "POST";
    if (command) requests.push(init.body);
    const load = catalog;
    const preference = saving && pathname === "/api/v1/assistant/model-preference";
    if (pathname === "/api/v1/assistant/respond" || pathname === "/api/v1/assistant/turns") turns.push(pathname);
    const response = await send(input, init);
    if (command) replies.push(response.clone());
    if (preference) preferences.push(response.clone());
    if (pathname === "/api/v1/assistant/models") load.status = response.status;
    return response;
  });
  return {
    requests, replies, preferences, turns,
    observeSave: (active: boolean) => { saving = active; },
    nextCatalog() {
      catalog = {};
      return catalog;
    },
  };
}

it("saves the selected profile's Assistant model and keeps it through catalog loss and recovery", async () => {
  const relay = await world.open("assistant-models");
  const profile = await relay.client.readProfileSession();
  assert.ok(profile.state === "active");
  assert.ok(relay.client.assistantModelPreference !== undefined);
  const before = await relay.client.assistantModelPreference();
  assert.equal(relay.stored.assistantPreference(), undefined);
  assert.equal(before.profileId, profile.profileId);
  assert.equal(before.epoch, profile.epoch);
  assert.equal(before.revision, 0);
  assert.deepEqual(before.preference, { slug: "gpt-6.1-sol", effort: "medium" });
  const traffic = observeModelTraffic();
  const { requests, replies, preferences, turns } = traffic;
  const reopen = async () => {
    if (panel()) await relay.press(panel, /^Close assistant$/u);
    const catalog = traffic.nextCatalog();
    await relay.show();
    await relay.press(() => document.querySelector("[data-startup-loading]") ? null : document, /^Assistant$/u);
    assert.ok(panel(), "the revealed launcher opened the Assistant");
    return relay.waitFor(() => catalog.status, "this dashboard's model catalog response");
  };
  assert.equal(await reopen(), 200);
  const initial = await relay.waitFor(trigger, "the served model menu");
  assert.equal(initial.getAttribute("aria-label"), "Model: GPT-6.1 Sol, Medium effort");
  const items = await openModels(initial);
  assert.deepEqual(items.map(item => item.textContent), ["GPT-6.1 Sol", "GPT-6.1 Terra", "Light", "Medium", "High", "xHigh", "Max"]);
  assert.equal(requests.length, 0);
  const terra = items[1];
  assert.ok(terra);
  assert.equal(terra.getAttribute("aria-checked"), "false");
  traffic.observeSave(true);
  await act(async () => { terra.click(); });
  const reply = await relay.waitFor(() => replies[0], "the preference command result");
  const result = CommandResultSchema.parse(await reply.json());
  assert.ok(result.state === "applied", result.state);
  const preference = { slug: "gpt-6.1-terra", effort: "medium" };
  const saved = { ...before, revision: 1, preference };
  assert.equal(requests.length, 1);
  const [body] = requests;
  assert.ok(typeof body === "string", "expected the dashboard command JSON");
  const command = AssistantModelPreferenceCommandRequestSchema.parse(JSON.parse(body));
  assert.equal(command.requestedBy, "local-operator");
  assert.equal(command.source, "dashboard-assistant-model-preference");
  assert.deepEqual(command.target, { profileId: before.profileId, epoch: before.epoch, expectedRevision: before.revision });
  assert.deepEqual(command.payload, preference);
  assert.equal(result.commandId, command.commandId);
  assert.deepEqual(result.affectedTargets, [{ family: "assistant-model-preference", profileId: profile.profileId, revision: 1 }]);
  const readback = await relay.waitFor(() => preferences[1], "the dashboard preference readback after the command");
  traffic.observeSave(false);
  assert.deepEqual(AssistantModelPreferenceViewSchema.parse(await preferences[0].json()), before);
  assert.deepEqual(AssistantModelPreferenceViewSchema.parse(await readback.json()), saved);
  const stored = relay.stored.assistantPreference();
  assert.deepEqual(stored, { profileId: before.profileId, revision: 1, commandId: command.commandId, preference });
  assert.deepEqual(await relay.client.assistantModelPreference(), saved);
  const selected = "Model: GPT-6.1 Terra, Medium effort";
  assert.equal(trigger()?.getAttribute("aria-label"), selected);

  relay.setAssistantCatalog("missing");
  assert.equal(await reopen(), 503);
  await relay.waitFor(() => panel()?.querySelector("#hub-model-text")?.textContent === "GPT-6.1 Terra · Medium" ? true : undefined,
    "the saved choice after the catalog failed");
  assert.ok(!panel()?.querySelector("#hub-model-trigger"));
  assert.deepEqual(await relay.client.assistantModelPreference(), saved);
  relay.setAssistantCatalog("recovered");
  assert.equal(await reopen(), 200);
  const recovered = await relay.waitFor(trigger, "the recovered model menu");
  assert.equal(recovered.getAttribute("aria-label"), selected);
  const rows = await openModels(recovered);
  assert.deepEqual(rows.map(row => row.textContent), ["GPT-6.1 Terra", "Light", "Medium", "High", "xHigh", "Max"]);
  assert.deepEqual(rows.filter(row => row.getAttribute("aria-checked") === "true").map(row => row.textContent), ["GPT-6.1 Terra", "Medium"]);
  assert.deepEqual(await relay.client.assistantModelPreference(), saved);
  assert.deepEqual(relay.stored.assistantPreference(), stored);
  assert.equal(requests.length, 1);
  assert.deepEqual(turns, []);
  assert.equal(relay.stored.writeIntents(), 0);
  assert.deepEqual(relay.stored.writeAttempts(), []);
});
