// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { it, vi } from "vitest";
import { TooltipProvider } from "../../../../../src/dashboard/ds/ui.js";
import { DashboardCommandBindingProvider } from "../../../../../src/dashboard/state/client-context.js";
import { LogFeed, type LogTools } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-feed.js";
import type { LogDecisionCommand, LogStep } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";
import { LogSample } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-sample.js";
import { ActionDescriptorWireSchema } from "../../../../../src/models/dashboard/actions.js";
import { RowRevisionSchema } from "../../../../../src/models/dashboard/primitives.js";
import { RunDecisionWireSchema } from "../../../../../src/models/dashboard/run-decision.js";
import { RUN, clientFor, detail, longPage, selection } from "../../../../support/fixtures/dashboard/run-wiring-logs-fixtures.js";
import { mountRunWiring, mountedGateHarness } from "../../../../support/helpers/dashboard/run-wiring-harness.js";
import { TipClient, commandBindingFixture, serveRows, unreadable } from "../../../../support/helpers/dashboard/run-wiring-logs-harness.js";

const drawn = vi.hoisted((): string[] => []);
const framed = vi.hoisted((): string[] => []);
const cards = vi.hoisted((): string[] => []);
vi.mock("../../../../../src/dashboard/surfaces/shared/steps/step-frame.js", async importOriginal => {
  const original = await importOriginal<typeof import("../../../../../src/dashboard/surfaces/shared/steps/step-frame.js")>();
  return { ...original, StepFrame: (props: Parameters<typeof original.StepFrame>[0]) => {
    framed.push(props.title);
    return original.StepFrame(props);
  } };
});
vi.mock("../../../../../src/dashboard/surfaces/run-detail/logs/decision-card.js", async importOriginal => {
  const original = await importOriginal<typeof import("../../../../../src/dashboard/surfaces/run-detail/logs/decision-card.js")>();
  return { ...original, DecisionCard: (props: Parameters<typeof original.DecisionCard>[0]) => {
    cards.push(props.title);
    return original.DecisionCard(props);
  } };
});
vi.mock("../../../../../src/dashboard/surfaces/shared/steps/note-line.js", async importOriginal => {
  const original = await importOriginal<typeof import("../../../../../src/dashboard/surfaces/shared/steps/note-line.js")>();
  return { ...original, NoteLine: (props: Parameters<typeof original.NoteLine>[0]) => {
    drawn.push(props.message);
    return original.NoteLine(props);
  } };
});

const mount = mountRunWiring();

it("draws one entry when one line arrives in a log of 200 entries", async () => {
  const { binding } = commandBindingFixture();
  const { client, reads } = unreadable();
  const cancel = ActionDescriptorWireSchema.parse({ kind: "command", key: "cancel", command: "cancel", label: "Cancel", expectedVersion: 1,
    intent: "destructive", placement: ["menu"] });
  const revision = (rowRevision: number) => {
    const { row, workflowLabel } = selection();
    return { row: { ...row, actions: [cancel], rowRevision: RowRevisionSchema.parse(rowRevision) }, workflowLabel };
  };
  const serve = (rowRevision: number, length: number) => serveRows(binding.authority.dayState.rows,
    clientFor(path => path.endsWith("/logs") ? { section: "logs", payload: longPage(length) } : detail(revision(rowRevision))), RUN);
  const panel = (rowRevision: number) => createElement(TipClient, { client, children: createElement(DashboardCommandBindingProvider, { binding,
    children: createElement(LogSample, { selection: revision(rowRevision), onAction: () => undefined }) }) });
  await serve(1, 200);
  const root = await mount(panel(1));
  assert.equal(new Set(drawn).size, 200);
  drawn.length = 0;

  await act(async () => {
    await serve(2, 201);
    root.render(panel(2));
  });

  assert.ok(document.body.textContent?.includes("Entry 200"));
  assert.deepEqual(drawn, ["Entry 200"]);
  assert.deepEqual(reads, []);
});

it("leaves an unanswered card alone when one line arrives in a log of 200 entries", async () => {
  const gate = mountedGateHarness(mount)("ONE_CLICK");
  let length = 199;
  const run = gate.bind({ executeCommand: () => Promise.reject(new Error("nothing is sent")), logsForRun: () => longPage(length, 50) });
  await run.serve();
  await mount(run.panel(gate.selected));
  assert.equal(new Set(cards).size, 1);
  cards.length = 0;
  drawn.length = 0;

  length = 200;
  await act(async () => { await run.serve(); });

  assert.deepEqual(drawn, ["Entry 199"]);
  assert.deepEqual(cards, []);
});

it("draws one step when one line joins it, and looks for the opening place once per log", async () => {
  let looks = 0;
  const waiting: LogStep["entries"][number] = { kind: "decision", id: "waiting", time: "10:00:00 AM", get decision() {
    looks++;
    return { title: "Waiting for the site", state: "review" as const };
  } };
  const steps = (lines: number): readonly LogStep[] => Array.from({ length: 50 }, (_, index) => ({ id: `step-${index}`, time: "10:00:00 AM", title: `Step ${index}`,
    entries: index === 0 ? [waiting] : Array.from({ length: index === 49 ? lines : 1 }, (_line, line) => (
      { kind: "note" as const, id: `${index}-${line}`, time: "10:00:00 AM", message: `Line ${line}` })) }));
  let tools: LogTools | undefined;
  const navigation = (_jump: unknown, next: LogTools) => {
    tools = next;
    return null;
  };
  const feed = (shown: readonly LogStep[]) => createElement(TooltipProvider, null, createElement(LogFeed, { steps: shown, navigation }));
  const root = await mount(feed(steps(1)));
  framed.length = 0;
  await act(async () => root.render(feed(steps(2))));
  assert.deepEqual(framed, ["Step 49"]);

  looks = 0;
  await act(async () => tools?.setQuery("no such words"));
  assert.equal(looks, 0);
});

it("still updates a card whose answer is being sent, a finished step and a changed time", async () => {
  const served = RunDecisionWireSchema.parse({ type: "correct-value", title: "Enter the EID", options: [{ id: "retry-with-value", label: "Enter EID",
    hint: "Start again.", send: { via: "start-plan" }, input: { kind: "text", label: "Employee ID", pattern: "^10\\d{6}$" } }] });
  const feed = (command: LogDecisionCommand | undefined, state: "active" | "done", time: string) => {
    const steps: readonly LogStep[] = [{ id: "step", time: "10:00:00 AM", title: "Look up person", entries: [
      { kind: "note", id: "first", time: "10:00:00 AM", message: "Started" },
      { kind: "note", id: "read", time: "10:00:01 AM", message: state === "active" ? "Read record · Running" : "Read record · Done", state },
      { kind: "note", id: "timed", time, message: "Record checked" },
      { kind: "decision", id: "answer", time: "10:00:09 AM", decision: { title: "Enter the EID", state: "failed", served }, command },
    ] }];
    return createElement(TooltipProvider, null, createElement(LogFeed, { steps, onDecision: () => undefined }));
  };
  const text = () => document.body.textContent ?? "";
  const root = await mount(feed(undefined, "active", "10:00:02 AM"));
  assert.match(text(), /10:00:02 AM/u);
  assert.doesNotMatch(text(), /Pending/u);

  await act(async () => root.render(feed({ state: "pending" }, "active", "10:00:02 AM")));
  assert.match(text(), /Pending/u);
  await act(async () => root.render(feed({ state: "settled" }, "done", "10:00:02 AM")));
  assert.doesNotMatch(text(), /Pending|Running/u);
  assert.match(text(), /Read record · Done/u);
  assert.equal(document.querySelectorAll("svg.lucide-circle-check").length, 1);
  await act(async () => root.render(feed(undefined, "done", "10:00:07 AM")));
  assert.match(text(), /10:00:07 AM/u);
  assert.doesNotMatch(text(), /10:00:02 AM/u);
});
