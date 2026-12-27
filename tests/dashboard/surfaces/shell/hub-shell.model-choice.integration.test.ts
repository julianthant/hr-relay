// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, it, vi } from "vitest";
import { AssistantModelPreferenceCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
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

it("saves the selected profile's Assistant model and keeps it through catalog loss and recovery", async () => {
  const relay = await world.open("assistant-models");
  await relay.client.readProfileSession();
  assert.ok(relay.client.assistantModelPreference);
  const before = await relay.client.assistantModelPreference();
  assert.equal(relay.stored.assistantPreference(), undefined);
  assert.equal(before.revision, 0);
  const requests: string[] = [];
  const catalogs: number[] = [];
  let turns = 0;
  const send = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (init?.method === "POST" && url.pathname === "/api/v1/commands") requests.push(String(init.body));
    if (url.pathname === "/api/v1/assistant/respond") turns++;
    const response = await send(input, init);
    if (url.pathname === "/api/v1/assistant/models") catalogs.push(response.status);
    return response;
  });
  const reopen = async () => {
    if (panel()) await relay.press(panel, /^Close assistant$/u);
    await relay.show();
    await relay.press(() => document, /^Assistant$/u);
  };
  await reopen();
  const initial = await relay.waitFor(trigger, "the served model menu");
  assert.equal(initial.getAttribute("aria-label"), "Model: GPT-6.1 Sol, Medium effort");
  const items = await openModels(initial);
  assert.deepEqual(items.map(item => item.textContent), ["GPT-6.1 Sol", "GPT-6.1 Terra", "Light", "Medium", "High", "xHigh", "Max"]);
  assert.equal(requests.length, 0);
  await act(async () => items[1]!.click());
  const stored = await relay.waitFor(() => relay.stored.assistantPreference(), "the saved model");
  const preference = { slug: "gpt-6.1-terra", effort: "medium" };
  const saved = { ...before, revision: 1, preference };
  assert.equal(requests.length, 1);
  const command = AssistantModelPreferenceCommandRequestSchema.parse(JSON.parse(requests[0]!));
  assert.equal(command.requestedBy, "local-operator");
  assert.equal(command.source, "dashboard-assistant-model-preference");
  assert.deepEqual(command.target, { profileId: before.profileId, epoch: before.epoch, expectedRevision: before.revision });
  assert.deepEqual(command.payload, preference);
  assert.deepEqual(stored, { profileId: before.profileId, revision: 1, commandId: command.commandId, preference });
  assert.deepEqual(await relay.client.assistantModelPreference(), saved);
  const selected = "Model: GPT-6.1 Terra, Medium effort";
  assert.equal(trigger()?.getAttribute("aria-label"), selected);

  relay.setAssistantCatalog("missing");
  await reopen();
  await relay.waitFor(() => catalogs.includes(503) && panel()?.querySelector("#hub-model-text")?.textContent === "GPT-6.1 Terra · Medium" ? true : undefined,
    "the saved choice after the catalog failed");
  assert.ok(!panel()?.querySelector("#hub-model-trigger"));
  assert.deepEqual(await relay.client.assistantModelPreference(), saved);
  relay.setAssistantCatalog("recovered");
  await reopen();
  const recovered = await relay.waitFor(trigger, "the recovered model menu");
  assert.equal(recovered.getAttribute("aria-label"), selected);
  const rows = await openModels(recovered);
  assert.deepEqual(rows.map(row => row.textContent), ["GPT-6.1 Terra", "Light", "Medium", "High", "xHigh", "Max"]);
  assert.deepEqual(rows.filter(row => row.getAttribute("aria-checked") === "true").map(row => row.textContent), ["GPT-6.1 Terra", "Medium"]);
  assert.deepEqual(await relay.client.assistantModelPreference(), saved);
  assert.deepEqual(relay.stored.assistantPreference(), stored);
  assert.equal(requests.length, 1);
  assert.equal(turns, 0);
  assert.equal(relay.stored.writeIntents(), 0);
  assert.deepEqual(relay.stored.writeAttempts(), []);
});
