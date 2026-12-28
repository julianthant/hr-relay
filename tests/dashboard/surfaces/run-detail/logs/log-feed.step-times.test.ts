// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it } from "vitest";
import { TooltipProvider } from "../../../../../src/dashboard/ds/ui.js";
import { LogPanel } from "../../../../../src/dashboard/surfaces/run-detail/log-panel.js";
import { claimedLogView } from "../../../../../src/dashboard/surfaces/run-detail/logs/duo-wait-model.js";
import { logTimelineSample } from "../../../../support/fixtures/dashboard/log-preview/log-fixture.js";
import { LogFeed } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-feed.js";
import type { LogStep } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
Reflect.set(HTMLElement.prototype, "scrollTo", () => {});
Reflect.set(globalThis, "ResizeObserver", class { observe() {} disconnect() {} });
let root: Root | undefined;
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; document.body.replaceChildren(); });

const steps: readonly LogStep[] = [{ id: "s1", time: "1:24:00 PM", title: "Kuali extraction", entries: [
  { kind: "note", id: "n1", time: "1:24:00 PM", message: "Kuali Action · Done" },
  { kind: "note", id: "n2", time: "1:24:07 PM", message: "Separation Document · Done" },
  { kind: "note", id: "n3", time: "1:24:15 PM", message: "Separation Plan · Failed" }] }];

it("shows the stage time once and each step row with its own time", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(createElement(TooltipProvider, null, createElement(LogFeed, { steps }))));
  const times = [...document.querySelectorAll("time")].map(node => node.textContent);
  assert.deepEqual(times.filter(time => time?.startsWith("1:24")), ["1:24:00 PM", "1:24:00 PM", "1:24:07 PM", "1:24:15 PM"]);
  assert.ok(document.body.textContent?.includes("Separation Plan · Failed"));
});

it("draws each recorded step's state as its own icon", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const stateful: readonly LogStep[] = [{ id: "s2", time: "1:24:00 PM", title: "Read CRM", entries: [
    { kind: "note", id: "d", time: "1:24:00 PM", message: "Read record · Done", state: "done" },
    { kind: "note", id: "a", time: "1:24:05 PM", message: "Read dates · Running", state: "active" },
    { kind: "note", id: "f", time: "1:24:09 PM", message: "Read results · Failed", state: "failed", tone: "danger" }] }];
  await act(async () => root?.render(createElement(TooltipProvider, null, createElement(LogFeed, { steps: stateful }))));
  for (const icon of ["circle-check", "loader-circle", "circle-x"]) assert.equal(document.querySelectorAll(`svg.lucide-${icon}`).length, 1, icon);
});

it("spins only the running note during live work and stops on wait, completion or historical display", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const time = "1:24:05 PM";
  const notes: readonly LogStep[] = [{ id: "request", title: "Read request", time, entries: [
    { kind: "note", id: "done", time, message: "Read request · Done", state: "done" },
    { kind: "note", id: "active", time, message: "Department Option · Running", state: "active" },
    { kind: "note", id: "failed", time, message: "Read results · Failed", state: "failed" },
  ] }];
  for (const state of ["active", "cancelling", "waiting", "completed", "cancelled", "interrupted", "parked", "failed", "history"] as const) {
    const props = { title: "Hire", steps: notes, live: state !== "history",
      timeline: [{ id: "request", label: "Read request", state: state === "history" ? "active" as const : state, substeps: [] }] };
    await act(async () => root?.render(createElement(TooltipProvider, null, createElement(LogPanel, props))));
    const feed = host.querySelector('[aria-label="Run logs"]');
    assert.ok(feed?.textContent?.includes("Department Option · Running"));
    const icon = feed?.querySelector("svg.lucide-loader-circle");
    assert.equal(icon?.getAttribute("aria-hidden"), "true");
    const moving = state === "active" || state === "cancelling";
    assert.equal(icon?.classList.contains("animate-spin"), moving, state);
    assert.equal(icon?.classList.contains("motion-reduce:animate-none"), moving, state);
    assert.equal(feed?.querySelectorAll(".animate-spin").length, Number(moving));
  }
});

it("shows the planned steps before logs and keeps Duo under the current stripe with approval in its step", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const show = async (view: ReturnType<typeof claimedLogView>) => {
    await act(async () => root?.render(createElement(TooltipProvider, null, createElement(LogPanel, { title: "Separation", ...view }))));
  };
  const timeline = logTimelineSample("empty");
  await show(claimedLogView({ steps: [], timeline }, { time: "09:31:00" }));
  const strip = 'nav[aria-label="Run timeline"]';
  const logs = '[aria-label="Run logs"]';
  assert.deepEqual([...host.querySelectorAll(`${strip} .log-word`)].map(node => node.textContent), timeline.map(stage => stage.label));
  assert.equal(host.querySelector(`${strip} [aria-current="step"] .log-word`)?.textContent, "Read request");
  assert.deepEqual([...host.querySelectorAll(`${logs} h3`)].map(node => node.textContent), ["Read request"]);
  assert.equal(host.querySelector(`${logs} time`)?.textContent, "09:31:00");

  const time = "09:31:25";
  const running: LogStep = { id: "timecard", title: "Find and read the timecard", time, entries: [
    { kind: "note", id: "sign-in", time, state: "active", message: "Sign in · Running" },
  ] };
  const duo = { system: "Kronos", since: "2026-01-01T09:31:25Z", nowIso: "2026-01-01T09:43:04Z" };
  const recorded = [
    { id: "request", title: "Read request", time: "09:31:00", entries: [] },
    running,
    { id: "session", title: "Browser session", time: "09:31:26", entries: [] },
  ];
  await show(claimedLogView({ steps: recorded, timeline: logTimelineSample("reading") }, { time, duo }));
  const current = host.querySelector(`${strip} [data-stage="waiting"][data-duo-wait] [aria-current="step"]`);
  assert.equal(host.querySelectorAll(`${strip} [data-duo-wait]`).length, 1);
  assert.equal(current?.querySelector(".log-word")?.textContent, "Read timecard");
  assert.equal(current?.querySelector('.log-word + [aria-hidden="true"] + .log-meta')?.textContent, "Duo · 11m 39s");
  const approval = host.querySelectorAll(`${logs} section p`);
  assert.equal(approval.length, 1);
  assert.equal(approval[0].textContent, "Approve the Duo push on your phone to sign in to Kronos.");
  assert.equal(approval[0].closest("section")?.querySelector("h3")?.textContent, running.title);
  assert.deepEqual([...host.querySelectorAll(`${logs} time`)].map(node => node.textContent), ["09:31:00", time, time, "09:31:26"]);
  assert.doesNotMatch(host.querySelector(logs)?.textContent ?? "", /Duo ·|Running/u);
});

it("moves on to the next planned step instead of one that already says Not recorded", () => {
  const [first, second, ...rest] = logTimelineSample("empty");
  const passed = { ...first, statusLabel: "Not recorded" };
  const { timeline } = claimedLogView({ steps: [], timeline: [passed, second, ...rest] }, { time: "09:31:00" });
  assert.deepEqual(timeline.map(stage => [stage.state, stage.statusLabel]),
    [["pending", "Not recorded"], ["active", undefined], ...rest.map(stage => [stage.state, stage.statusLabel])]);
});
