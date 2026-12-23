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
type WorkspaceOptions = {
  post?: (request: unknown, count: number) => Promise<Response>;
  read?: (count: number, url: string) => Promise<Response>;
  nowIso?: string;
  unbound?: boolean;
};

function workspaceTransport(wire: typeof FIXTURE_INTAKE_VALIDATED, options: WorkspaceOptions) {
  const calls: unknown[] = [];
  const bodies: string[] = [];
  const readUrls: string[] = [];
  const client = createDashboardClient({ baseUrl: "http://intake.test", fetchImpl: (url, init) => {
    if (init?.method === "POST") {
      assert.ok(typeof init.body === "string");
      bodies.push(init.body);
      calls.push(JSON.parse(init.body));
      return options.post?.(calls.at(-1), calls.length) ?? Promise.reject(new Error("Synthetic refusal to reach server"));
    }
    readUrls.push(url);
    if (options.read !== undefined) return options.read(readUrls.length, url);
    return Promise.resolve(new Response(JSON.stringify(wire), { status: 200, headers: { "content-type": "application/json" } }));
  } });
  return { client, calls, bodies, readUrls };
}

function workspaceControls(host: HTMLElement) {
  const button = (text: string) => {
    const element = [...host.querySelectorAll("button")].find(button => button.textContent?.trim() === text);
    assert.ok(element, `Missing ${text}: ${host.textContent}`);
    return element;
  };
  const step = async (name: string) => {
    const tab = [...host.querySelectorAll<HTMLButtonElement>('[aria-label="Intake steps"] button')].find(node => node.textContent?.endsWith(name));
    assert.ok(tab, `Missing step ${name}`);
    await flush(() => tab.click());
    assert.equal(tab.closest("li")?.getAttribute("aria-current"), "step");
    return tab;
  };
  const tick = async (label: string) => {
    const text = [...host.querySelectorAll("label")].find(node => node.textContent?.includes(label));
    assert.ok(text, `Missing ${label}`);
    await flush(() => text.click());
  };
  const type = async (name: string, value: string) => {
    const input = host.querySelector<HTMLInputElement>(`input[name="${name}"]`);
    assert.ok(input, `Missing ${name}`);
    await flush(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const description = () => {
    const id = host.querySelector('[role="dialog"]')?.getAttribute("aria-describedby");
    assert.ok(id, "Missing dialog description");
    return document.getElementById(id)?.textContent ?? "";
  };
  return { button, step, tick, type, description };
}

export async function mountIntakeWorkspace(wire = FIXTURE_INTAKE_VALIDATED, options: WorkspaceOptions = {}) {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const host = document.body;
  const { client, ...sent } = workspaceTransport(wire, options);
  let enqueued = 0;
  let closed = 0;
  const render = (visible = true, requestKey = 0, binding?: { actorId: string; nowIso: string }) => {
    const workspace = visible ? createElement(IntakeWorkspace, {
      workflowLabel: "Synthetic intake",
      actorId: binding?.actorId ?? "local-operator",
      supportsDryRun: true,
      sessionId: wire.intakeSessionId,
      onClose: () => { closed++; },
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
  return { host, ...workspaceControls(host), ...sent, render, get enqueued() { return enqueued; }, get closed() { return closed; } };
}
