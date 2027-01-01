// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, it, vi } from "vitest";
import { CommandExecutor } from "../../../src/dashboard/app/commands/command-executor.js";
import { withholdOpenDayStream } from "../../support/helpers/dashboard/held-day-stream.js";
import { createRunJourneyWorld } from "../../support/helpers/dashboard/run-journey-world.js";
import { EXECUTOR_EID } from "../../support/helpers/executor-sessions.js";

const world = createRunJourneyWorld();
afterEach(async () => {
  vi.restoreAllMocks();
  await world.cleanup();
}, 60_000);

it.each([
  { type: "pause", button: /^Pause$/u },
  { type: "resume", button: /^Resume$/u },
  { type: "rename", button: undefined },
  { type: "bump", button: /^Run next$/u },
] as const)("confirms $type once from the Queue while the day stream is held", async ({ type, button }) => {
  const stream = withholdOpenDayStream();
  const relay = await world.open();
  relay.worker.removeDuoSetup();
  const runId = await relay.start("person-lookup", {
    mode: "search", crmCheck: true, keepNonHdh: false, includeCrmDates: true, emplId: EXECUTOR_EID,
  }, { priority: "bulk" });
  await relay.show(runId);
  const row = () => document.querySelector<HTMLElement>(`[data-demo-row-id="${runId}"]`);
  await relay.waitFor(() => row()?.querySelector('button[aria-label="Pause"]:enabled'), "the queued lookup");
  if (type === "resume") {
    await relay.press(row, /^Pause$/u);
    await relay.waitFor(() => row()?.querySelector("[data-queue-mark]")?.textContent === "Paused" ? true : undefined, "the served pause");
  }
  const before = await relay.queueRow(runId);
  assert.equal(before.priority, "bulk");
  assert.equal(before.pause !== undefined, type === "resume");
  stream.hold(() => row()?.getAttribute("aria-label") ?? undefined);
  const sent = vi.spyOn(globalThis, "fetch");
  const execute = vi.spyOn(CommandExecutor.prototype, "execute");
  if (button === undefined) {
    const title = row()?.querySelector("[data-demo-row-title]");
    assert.ok(title);
    await act(async () => { title.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
    await relay.type(row, "Run name", "April lookup");
    await act(async () => { row()?.querySelector<HTMLInputElement>('input[aria-label="Run name"]')?.blur(); });
  } else await relay.press(row, button);
  const result = await relay.waitFor(() => execute.mock.settledResults.find(entry => entry.type !== "incomplete"), "the Queue command result");
  assert.equal(result.type, "fulfilled");
  const outcome = result.value;
  assert.equal(outcome.kind, "confirmed");
  assert.deepEqual(relay.stored.runCommands(runId, type), [{ commandId: outcome.commandId, state: "applied" }]);
  const posts = sent.mock.calls.filter(([url, init]) => new URL(url instanceof Request ? url.url : url).pathname === "/api/v1/commands" && init?.method === "POST");
  assert.equal(posts.length, 1);
  assert.deepEqual(stream.reloads(), []);
  assert.equal(relay.stored.writeIntents(), 0);
}, 180_000);
