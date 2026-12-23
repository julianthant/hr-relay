// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { describe, it } from "vitest";
import { CommandResultSchema, DashboardCommandRequestSchema, type CommandResult } from "../../../src/rules/commands/commands.js";
import { RUN, clientFor, detail, page, selection } from "../../support/fixtures/dashboard/run-wiring-logs-fixtures.js";
import { bound, commandBindingFixture, refused, serveRows } from "../../support/helpers/dashboard/run-wiring-logs-harness.js";
import { mountRunWiring, mountedGateHarness } from "../../support/helpers/dashboard/run-wiring-harness.js";

const mount = mountRunWiring();
const prepareGate = mountedGateHarness(mount);
const region = () => document.querySelector("[aria-label='Run logs']");
const timeline = () => document.querySelector("nav[aria-label='Run timeline']");
const hidden = (part: Element | null) => part !== null && part.closest(".invisible") !== null;
const message = () => document.querySelector("[data-log-cover] [role=alert]")?.textContent;
const button = (label: string) => [...document.querySelectorAll("button")].find(control => (control.getAttribute("aria-label") ?? control.textContent) === label);

async function openLogs() {
  const h = commandBindingFixture();
  const { rows } = h.binding.authority.dayState;
  const client = clientFor(path => path.endsWith("/logs") ? { section: "logs", payload: page() } : detail());
  await serveRows(rows, client, RUN);
  await mount(bound(client, h.binding, selection()));
  return {
    good: () => act(() => serveRows(rows, client, RUN)),
    fail: (code = "DASHBOARD_READ_FAILED", retryable = true) => act(() => serveRows(rows, client, RUN, refused(code, retryable))),
  };
}

async function openGate(mode: "ONE_CLICK" | "CHOOSE", executeCommand: (envelope: unknown) => Promise<CommandResult>) {
  const { gate, selected, bind } = prepareGate(mode);
  const { client, binding, serve, panel } = bind({ executeCommand });
  const { rows } = binding.authority.dayState;
  await serve();
  await mount(panel(selected));
  return {
    gate, good: () => act(() => serve()),
    failTwice: async () => {
      for (let read = 0; read < 2; read += 1) await act(() => serveRows(rows, client, RUN, refused("DASHBOARD_READ_FAILED", true)));
    },
  };
}

describe("logs whose read fails after a good one", () => {
  it("keeps the log lines through one failed read and hides them with the step bar after the second in a row", async () => {
    const h = await openLogs();
    const [lines, steps] = [region(), timeline()];
    assert.ok(lines);
    assert.ok(steps);
    const state = () => [message(), hidden(lines), hidden(steps)];
    await h.fail();
    assert.deepEqual(state(), [undefined, false, false]);
    await h.good();
    await h.fail();
    assert.deepEqual(state(), [undefined, false, false]);
    await h.fail();
    assert.deepEqual(state(), ["Could not load logs", true, true]);
    assert.equal(button("Search logs")?.disabled, true);
    assert.ok(document.querySelector("header h2")?.textContent);
    await h.fail();
    assert.deepEqual(state(), ["Could not load logs", true, true]);
    await h.good();
    assert.deepEqual(state(), [undefined, false, false]);
    assert.equal(button("Search logs")?.disabled, false);
    assert.ok(region() === lines);
    assert.ok(timeline() === steps);
  });

  it.each([
    ["INTERNAL_FAILURE", false, []],
    ["DASHBOARD_READ_MODEL_UNAVAILABLE", true, []],
    ["DATABASE_WRITER_UNAVAILABLE", true, []],
    ["STORAGE_SNAPSHOT_CHANGED", true, []],
    ["PROJECTION_DEGRADED", true, []],
    ["SECTION_UNAVAILABLE", false, ["Could not load logs"]],
    ["READ_LANE_RESTARTED", true, ["Could not load logs"]],
  ] as const)("waits for the server's next read after %s only when the server reads again", async (code, retryable, said) => {
    const h = await openLogs();
    await h.fail(code, retryable);
    assert.deepEqual([...document.querySelectorAll("[role=alert]")].map(alert => alert.textContent), said);
  });

  it("brings back the picked row, its card and the reading position", async () => {
    const h = await openGate("CHOOSE", () => Promise.reject(new Error("nothing is sent")));
    const picks = () => [...document.querySelectorAll<HTMLButtonElement>("button[role=radio]")];
    const lines = region();
    assert.ok(lines);
    const chosen = picks().find(pick => pick.getAttribute("aria-checked") === "false");
    assert.ok(chosen);
    await act(async () => chosen.click());
    const checked = picks().map(pick => pick.getAttribute("aria-checked"));
    assert.equal(chosen.getAttribute("aria-checked"), "true");
    lines.scrollTop = 90;
    await h.failTwice();
    assert.deepEqual([message(), hidden(chosen)], ["Could not load logs", true]);
    await h.good();
    assert.deepEqual([message(), hidden(chosen), lines.scrollTop], [undefined, false, 90]);
    assert.deepEqual(picks().map(pick => pick.getAttribute("aria-checked")), checked);
    assert.ok(picks().includes(chosen));
  });

  it("neither resends nor drops an answer that is on its way", async () => {
    const sent: string[] = [];
    let reply: ((result: CommandResult) => void) | undefined;
    const h = await openGate("ONE_CLICK", envelope => new Promise(resolve => {
      sent.push(DashboardCommandRequestSchema.parse(envelope).commandId);
      reply = resolve;
    }));
    const approve = button(h.gate.decision!.options[0].label);
    assert.ok(approve);
    await act(async () => approve.click());
    await h.failTwice();
    assert.equal(message(), "Could not load logs");
    await h.good();
    assert.equal(sent.length, 1);
    assert.match(region()?.textContent ?? "", /Pending/u);
    await act(async () => reply?.(CommandResultSchema.parse({ state: "rejected", commandId: sent[0], code: "policy-refused", message: "Refused" })));
    assert.equal(sent.length, 1);
    assert.doesNotMatch(region()?.textContent ?? "", /Pending/u);
  });
});
