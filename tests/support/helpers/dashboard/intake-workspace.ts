import type { LaunchModes } from "../../../../src/models/dashboard/bootstrap.js";
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { IntakeWorkspace } from "../../../../src/dashboard/surfaces/intake/intake.js";
import { FIXTURE_INTAKE_VALIDATED } from "../../fixtures/dashboard/fixture-intake.js";
import { FixtureCommandBinding } from "./command-binding.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
Reflect.set(globalThis, "ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
let root: Root | undefined;
export async function flush(work: () => void) {
  await act(async () => {
    work();
    await Promise.resolve();
  });
}
export async function unmountIntakeWorkspace() {
  await flush(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
}
type IntakeWorkspaceOptions = {
  post?: (request: unknown, count: number) => Promise<Response>;
  read?: (count: number, url: string) => Promise<Response>;
  nowIso?: string;
  unbound?: boolean;
  launchModes?: (workflowId: string) => LaunchModes | undefined;
};
function recordIntakeFetch(wire: typeof FIXTURE_INTAKE_VALIDATED, options: IntakeWorkspaceOptions) {
  const calls: unknown[] = [];
  const bodies: string[] = [];
  const readUrls: string[] = [];
  const fetchImpl = (url: string, init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST") {
      assert.ok(typeof init.body === "string");
      bodies.push(init.body);
      calls.push(JSON.parse(init.body));
      return options.post?.(calls.at(-1), calls.length) ?? Promise.reject(new Error("Synthetic refusal to reach server"));
    }
    readUrls.push(url);
    if (options.read !== undefined) return options.read(readUrls.length, url);
    return Promise.resolve(new Response(JSON.stringify(wire), { status: 200, headers: { "content-type": "application/json" } }));
  };
  return { calls, bodies, readUrls, fetchImpl };
}
export async function mountIntakeWorkspace(wire = FIXTURE_INTAKE_VALIDATED, options: IntakeWorkspaceOptions = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const { calls, bodies, readUrls, fetchImpl } = recordIntakeFetch(wire, options);
  let enqueued = 0;
  const client = createDashboardClient({ baseUrl: "http://intake.test", fetchImpl });
  const render = (visible = true, requestKey = 0, binding?: { actorId: string; nowIso: string }) => {
    const workspace = visible ? createElement(IntakeWorkspace, {
      workflowLabel: "Synthetic intake",
      actorId: binding?.actorId ?? "local-operator",
      launchModes: options.launchModes ?? ((): LaunchModes => ({ state: "live", supportsDryRun: true })),
      sessionId: wire.intakeSessionId,
      onClose: () => {},
      onEnqueued: () => { enqueued++; },
    }) : null;
    const children = options.unbound ? workspace : createElement(FixtureCommandBinding, {
      actorId: "local-operator",
      requestKey,
      ...(options.nowIso === undefined ? {} : { nowIso: options.nowIso }),
      ...binding,
      children: workspace,
    });
    return flush(() => root?.render(createElement(DashboardClientProvider, { client, children })));
  };
  await render();
  const button = (text: string) => {
    const element = [...host.querySelectorAll("button")].find(button => button.textContent?.trim() === text);
    assert.ok(element, `Missing ${text}: ${host.textContent}`);
    return element;
  };
  return { host, button, calls, bodies, readUrls, render, get enqueued() { return enqueued; } };
}
