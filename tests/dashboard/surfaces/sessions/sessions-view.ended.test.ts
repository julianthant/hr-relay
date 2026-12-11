// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it } from "vitest";
import { TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { SessionsView } from "../../../../src/dashboard/surfaces/sessions/sessions-view.js";
import type { SessionControl, SessionWorker } from "../../../../src/dashboard/surfaces/sessions/sessions-view-model.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
});

const worker = (id: string, state: SessionWorker["state"], ended?: true): SessionWorker => ({ id, label: id, workflowId: "person-lookup", workflow: "Person Lookup",
  action: "", state, browsers: [], ...(ended === undefined ? {} : { ended }) });

it("keeps a failed worker with no run under Show ended, out of the header counts, with Restart working", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const sent: [string, SessionControl][] = [];
  const workers = [worker("live", "running"), worker("with-run", "failed"), worker("no-run", "failed", true)];
  root = createRoot(host);
  await act(async () => root?.render(createElement(TooltipProvider, null, createElement(SessionsView, { data: { state: "ready", workers }, open: true,
    onOpenChange: () => undefined, onControl: (id, control) => sent.push([id, control]) }))));
  const header = host.querySelector(".session-pill-counts")?.textContent ?? "";
  assert.match(header, /1 running/);
  assert.match(header, /1 failed/);
  assert.equal(host.querySelectorAll("article").length, 2);
  const toggle = [...host.querySelectorAll("button")].find(button => button.textContent === "Show 1 ended");
  assert(toggle);
  await act(async () => toggle.click());
  assert.equal(host.querySelectorAll("article").length, 3);
  const restarts = host.querySelectorAll<HTMLButtonElement>('button[aria-label="Restart"]');
  assert.equal(restarts.length, 2);
  const ended = host.querySelector('article[aria-label*="no-run"]');
  assert(ended);
  await act(async () => ended.querySelector<HTMLButtonElement>('button[aria-label="Restart"]')?.click());
  assert.deepEqual(sent, [["no-run", "retry"]]);
});
