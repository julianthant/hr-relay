// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, useContext, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { SETTINGS_READ_DEADLINE_MS } from "../../../src/dashboard/client/read-deadline.js";
import { EnvironmentLabel } from "../../../src/dashboard/app/environment-label.js";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { DashboardAccessContext } from "../../../src/dashboard/state/client-context-model.js";
import { DASHBOARD_BUILD_STAMP_META, DashboardEnvironmentSchema } from "../../../src/models/dashboard/environment.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

afterEach(() => { document.head.replaceChildren(); document.body.replaceChildren(); });

function stamp(content: object | undefined): void {
  if (content === undefined) return;
  const meta = document.createElement("meta");
  meta.name = DASHBOARD_BUILD_STAMP_META;
  meta.content = JSON.stringify(content);
  document.head.append(meta);
}

async function renderLabel(served: () => Response, children?: ReactNode): Promise<HTMLElement> {
  const client = createDashboardClient({ baseUrl: "http://localhost:3938", fetchImpl: async url => {
    assert.equal(new URL(url).pathname, "/api/v1/environment");
    return served();
  } });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(DashboardClientProvider, { client, children: createElement(EnvironmentLabel, {}, children) })));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  return host;
}

async function assertLabel(environment: object, build: object | undefined, text: string): Promise<void> {
  stamp(build);
  const host = await renderLabel(() => Response.json(environment));
  assert.equal(host.querySelector('[aria-label="Runtime profile"]')?.textContent, text);
  assert.ok(host.querySelector('[role="alert"]') === null);
}

it.each([
  ["a seeded dashboard", { kind: "installed", profile: "development", scenario: "everyday" }, { branch: "task/review", commit: "3bd36f7" }, "task/review · 3bd36f7 · Seeded · everyday"],
  ["seeded staging", { kind: "installed", profile: "staging", scenario: "everyday" }, { branch: "staging", commit: "3bd36f7" }, "staging · 3bd36f7 · Seeded · everyday"],
  ["an interactive seeded dashboard", { kind: "installed", profile: "development", scenario: "everyday", interactive: true }, { branch: "task/review", commit: "3bd36f7" }, "task/review · 3bd36f7 · Seeded · Interactive"],
  ["a seeded dashboard without a stamped branch", { kind: "installed", profile: "development", scenario: "empty" }, { commit: "3bd36f7" }, "Unknown environment"],
] as const)("labels %s from the seeded environment and the build stamp", async (_title, environment, build, text) => {
  await assertLabel(environment, build, text);
});

it.each([
  ["production", { kind: "installed", profile: "production" }, { branch: "main", commit: "3bd36f7" }, "Production · 3bd36f7"],
  ["a missing commit", { kind: "installed", profile: "development" }, { branch: "development" }, "Unknown environment"],
  ["a build without a stamp", { kind: "installed", profile: "production" }, undefined, "Unknown environment"],
] as const)("labels %s from the installed environment and the build stamp", async (_title, environment, build, text) => {
  await assertLabel(environment, build, text);
});

it.each([
  ["a staging copy", { kind: "installed", profile: "staging" }, { branch: "staging", commit: "3bd36f7" }, "staging · 3bd36f7"],
  ["a development copy", { kind: "installed", profile: "development" }, { branch: "development", commit: "3bd36f7" }, "development · 3bd36f7"],
  ["a branch copy", { kind: "installed", profile: "development" }, { branch: "task/demo", commit: "3bd36f7" }, "task/demo · 3bd36f7"],
  ["an unstamped branch", { kind: "installed", profile: "staging" }, { commit: "3bd36f7" }, "Unknown environment"],
] as const)("labels installed %s by its stamped branch", async (_title, environment, build, text) => {
  await assertLabel(environment, build, text);
});

it("shows the failure notice rather than a guessed label when the environment read fails", async () => {
  stamp({ branch: "main", commit: "3bd36f7" });
  const host = await renderLabel(() => new Response("unavailable", { status: 500 }));
  assert.ok(host.querySelector('[aria-label="Runtime profile"]') === null);
  assert.match(host.querySelector('[role="alert"]')?.textContent ?? "", /Dashboard environment is unavailable\./u);
});


it("bounds a stalled environment read and ignores its late sample response after Retry", async () => {
  vi.useFakeTimers();
  const pending = Promise.withResolvers<Response>();
  let reads = 0;
  const client = createDashboardClient({ baseUrl: "http://localhost:3938", fetchImpl: async () =>
    ++reads === 1 ? pending.promise : Response.json({ kind: "installed", profile: "production" }) });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    stamp({ branch: "main", commit: "3bd36f7" });
    await act(async () => root.render(createElement(DashboardClientProvider, { client, children: createElement(EnvironmentLabel, {}, children) })));
    await act(async () => { await vi.advanceTimersByTimeAsync(SETTINGS_READ_DEADLINE_MS); });
    const retry = host.querySelector<HTMLButtonElement>('[role="alert"] button');
    assert.ok(retry);
    await act(async () => retry.click());
    assert.equal(reads, 2);
    assert.equal(host.querySelector('[aria-label="Runtime profile"]')?.textContent, "Production · 3bd36f7");
    await act(async () => pending.resolve(Response.json({ kind: "installed", profile: "development", scenario: "everyday" })));
    assert.equal(host.querySelector('[aria-label="Runtime profile"]')?.textContent, "Production · 3bd36f7");
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
  }
});

function AccessProbe() { return createElement("output", {}, useContext(DashboardAccessContext)); }

it.each([
  ["a read-only seeded dashboard", { kind: "installed", profile: "development", scenario: "everyday" }, "sample"],
  ["an interactive seeded dashboard", { kind: "installed", profile: "development", scenario: "everyday", interactive: true }, "installed"],
] as const)("gives %s its own command access", async (_title, environment, access) => {
  const host = await renderLabel(() => Response.json(environment), createElement(AccessProbe));
  assert.equal(host.querySelector("output")?.textContent, access);
});

it.each([
  ["production", { kind: "installed", profile: "production", scenario: "everyday", interactive: true }],
  ["an unseeded copy", { kind: "installed", profile: "development", interactive: true }],
  ["a withdrawn flag", { kind: "installed", profile: "development", scenario: "everyday", interactive: false }],
])("refuses an interactive environment on %s", (_title, environment) => {
  assert.equal(DashboardEnvironmentSchema.safeParse({ kind: "installed", profile: "development", scenario: "everyday", interactive: true }).success, true);
  assert.equal(DashboardEnvironmentSchema.safeParse(environment).success, false);
});
