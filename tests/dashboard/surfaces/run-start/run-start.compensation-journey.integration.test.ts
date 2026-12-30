// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, beforeEach, it, vi } from "vitest";
import { RUNTIME_PROFILE_ENV } from "../../../../src/models/config/secrets.js";
import { createRunJourneyWorld } from "../../../support/helpers/dashboard/run-journey-world.js";

const world = createRunJourneyWorld();
beforeEach(() => { vi.stubEnv(RUNTIME_PROFILE_ENV, "development"); });
afterEach(() => { vi.unstubAllEnvs(); });
afterEach(world.cleanup, 60_000);
const logs = () => document.querySelector<HTMLElement>('[aria-label="Selected run logs"]');
const preview = () => logs()?.querySelector<HTMLElement>('[aria-label="Full dry-run preview"]');
async function start(relay: Awaited<ReturnType<typeof world.open>>, emplId = "10000001") {
  await relay.show();
  await relay.press(() => document, /^Start run: Compensation Update$/u);
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
  const editor = await relay.waitFor(() => dialog()?.querySelector("textarea"), "the employee ID input");
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.bind(editor);
  assert.ok(setter);
  await act(async () => {
    setter(emplId);
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await relay.press(dialog, /^Next$/u);
  await relay.press(dialog, /^Start dry run$/u);
  return relay.waitFor(() => relay.stored.runs()[0]?.runId, "the queued compensation run");
}

it("shows the compensation preview after reopening and reruns it without a save", async () => {
  const relay = await world.open();
  relay.worker.holdSearch();
  const id = await start(relay);
  await relay.waitFor(() => relay.worker.searchHeld() || undefined, "the first employment check");
  await relay.show(id);
  const row = () => document.querySelector<HTMLElement>(`[data-demo-row-id="${id}"]`);
  await relay.press(row, /^Pause$/u);
  await relay.waitFor(() => relay.stored.runs().find(run => run.runId === id && run.state === "queued"), "the paused run");
  relay.worker.releaseSearch();
  await relay.press(row, /^Resume$/u);
  await relay.ends(id, "done");
  const section = await relay.client.runSection(id, "logs");
  assert.ok(section.section === "logs" && section.payload.nextCursor.state === "absent");
  assert.ok(section.payload.rows?.some(row => row.kind === "observed"));
  assert.doesNotMatch(JSON.stringify(section), /10000001|Lee, Jordan|Pay Increase to|"value":"?18(?:\.25)?"?[,}]|\$18\.25/u);
  await relay.show(id);
  const result = await relay.waitFor(preview, "the compensation preview");
  assert.match(result.textContent ?? "", /Not clicked/u);
  assert.equal(relay.stored.writeIntents(), 0);
  await relay.show(id);
  await relay.waitFor(preview, "the stored preview");
  await relay.press(logs, /^More actions$/u);
  const rerun = await relay.waitFor(() => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent === "Rerun"), "Rerun");
  await act(async () => { rerun.click(); });
  const next = await relay.waitFor(() => relay.stored.runs().find(run => run.runId !== id), "the second dry run");
  await relay.ends(next.runId, "done");
  await relay.show(next.runId);
  assert.match((await relay.waitFor(preview, "the repeated preview")).textContent ?? "", /Not clicked/u);
  assert.equal(relay.stored.writeIntents(), 0);
  assert.deepEqual(relay.compensationSubmissions(), []);
}, 180_000);

it("stops a different employee before staging compensation", async () => {
  const relay = await world.open();
  const id = await start(relay, "10000002");
  await relay.ends(id, "failed");
  await relay.show(id);
  await relay.waitFor(() => logs()?.querySelector('[data-decision-state="failed"]'), "the failed employee check");
  assert.equal(relay.stored.failures()[0]?.nodeId, "compensation-eligibility");
  assert.ok(preview() === null);
  assert.equal(relay.stored.writeIntents(), 0);
  assert.deepEqual(relay.compensationSubmissions(), []);
}, 180_000);

it("cancels a held compensation check from the Queue without a submission", async () => {
  const relay = await world.open();
  relay.worker.holdSearch();
  const id = await start(relay);
  await relay.waitFor(() => relay.worker.searchHeld() || undefined, "the employment check");
  await relay.show(id);
  await relay.press(() => document.querySelector(`[data-demo-row-id="${id}"]`), /^Cancel run$/u);
  relay.worker.releaseSearch();
  await relay.ends(id, "cancelled");
  assert.equal(relay.stored.writeIntents(), 0);
  assert.deepEqual(relay.compensationSubmissions(), []);
}, 180_000);
