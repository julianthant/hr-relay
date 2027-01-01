// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it } from "vitest";
import { TooltipProvider } from "../../../../../src/dashboard/ds/ui.js";
import { LogPanel } from "../../../../../src/dashboard/surfaces/run-detail/log-panel.js";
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

it("spins only the active note during live work and stops on waits and history", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const time = "1:24:05 PM";
  const notes: readonly LogStep[] = [{ id: "read", title: "Read record", time, entries: [
    { kind: "note", id: "done", time, message: "Open record · Done", state: "done" },
    { kind: "note", id: "earlier", time, message: "Start recorded in an earlier attempt", historicalStart: true },
    { kind: "note", id: "active", time, message: "Read dates · Running", state: "active" },
    { kind: "note", id: "failed", time, message: "Read results · Failed", state: "failed" },
  ] }];
  for (const state of ["active", "waiting", "active", "cancelling", "parked", "interrupted", "completed", "cancelled", "failed", "history"] as const) {
    const timeline = [{ id: "read", label: "Read record", state: state === "history" ? "active" as const : state, substeps: [] }];
    const body = { initialStepId: "read", live: state !== "history" };
    await act(async () => root?.render(createElement(TooltipProvider, null,
      createElement(LogPanel, { title: "Read record", steps: notes, timeline, body }))));
    const feed = host.querySelector('[aria-label="Run logs"]');
    assert.ok(feed);
    assert.ok(feed.textContent?.includes("Read dates · Running"));
    const icon = feed.querySelector("svg.lucide-loader-circle");
    assert.equal(icon?.getAttribute("aria-hidden"), "true");
    const moving = state === "active" || state === "cancelling";
    assert.equal(icon?.classList.contains("animate-spin"), moving, state);
    assert.equal(icon?.classList.contains("motion-reduce:animate-none"), moving, state);
    assert.equal(feed.querySelectorAll(".animate-spin").length, Number(moving), state);
  }
});
