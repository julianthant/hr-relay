import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, vi } from "vitest";
import { CommandExecutor, type CommandOutcome, type CommandExecutionScope } from "../../../../src/dashboard/app/commands/command-executor.js";
import type { DashboardCommandBinding } from "../../../../src/dashboard/app/dashboard-app-model.js";
import { createRowStore, type DashboardClient } from "../../../../src/dashboard/client/index.js";
import { TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { DashboardClientProvider, DashboardCommandBindingProvider } from "../../../../src/dashboard/state/client-context.js";
import { useRunWiring, type RunWiringConfirm } from "../../../../src/dashboard/state/run-wiring-adapter.js";
import { launchWorkflows } from "../../../../src/dashboard/surfaces/run-start/run-launch-model.js";
import { buildWorkflowCatalog } from "../../../../src/dashboard/surfaces/workflows/workflow-catalog-model.js";
import { LogSample } from "../../../../src/dashboard/surfaces/run-detail/logs/log-sample.js";
import type { LogSelection } from "../../../../src/dashboard/surfaces/run-detail/logs/log-selection-model.js";
import { RunDetailSectionResponseSchema, type IdentityGateDetailWire } from "../../../../src/models/dashboard/run-detail.js";
import { FIXTURE_BOOTSTRAP } from "../../fixtures/dashboard/fixture-bootstrap.js";
import { RUN, gateSelection, openIdentityGate, page, runIdentityFixtures } from "../../fixtures/dashboard/run-wiring-logs-fixtures.js";
import { FIXTURE_DAY_WIRE } from "./mock-world/fixture-queue.js";
import { bound, commandBindingFixture, serveRows } from "./run-wiring-logs-harness.js";
import { serveRunPanel } from "./serve-run-panel.js";

function runWiringRoots(options: { animationFrames?: boolean; checkUnmount?: () => void }) {
  const mounted = new Set<() => void>();
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    if (options.animationFrames) {
      vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 0));
      vi.stubGlobal("cancelAnimationFrame", clearTimeout);
    }
  });
  afterEach(async () => {
    await act(async () => { for (const unmount of mounted) unmount(); });
    document.body.replaceChildren();
    if (options.animationFrames) window.history.replaceState(null, "", "/");
    vi.unstubAllGlobals();
    options.checkUnmount?.();
  });
  return () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const unmount = () => { root.unmount(); mounted.delete(unmount); };
    mounted.add(unmount);
    return { render: root.render.bind(root), unmount };
  };
}

type AuthorityHarness = {
  actorId?: string;
  dayRequest?: object;
  catalog?: DashboardCommandBinding["authority"]["catalog"];
  day?: DashboardCommandBinding["authority"]["dayState"]["day"];
  state?: ReturnType<typeof useRunWiring>;
  outcomes: CommandOutcome[];
  refreshed: number;
  rows: ReturnType<typeof createRowStore>;
  serve: () => Promise<void>;
  render: (selected: LogSelection, key?: number) => Promise<void>;
  unmount: () => void;
};

export function authorityHarness(runId: string, at: string, servedBootstrap?: typeof FIXTURE_BOOTSTRAP) {
  const subscriptions = new Set<() => void>();
  const openRoot = runWiringRoots({ checkUnmount: () => {
    const remaining = subscriptions.size;
    subscriptions.clear();
    assert.equal(remaining, 0, "row-store subscribers after harness teardown");
  } });
  return async (client: DashboardClient, confirm?: RunWiringConfirm, renderLogs = false, serveOnRender = true): Promise<AuthorityHarness> => {
    const rows = createRowStore();
    const subscribe = rows.subscribe.bind(rows);
    rows.subscribe = listener => {
      const unsubscribe = subscribe(listener);
      subscriptions.add(unsubscribe);
      return () => { unsubscribe(); subscriptions.delete(unsubscribe); };
    };
    const root = openRoot();
    let served = !serveOnRender;
    const h: AuthorityHarness = {
      outcomes: [], refreshed: 0, rows, serve: () => serveRunPanel(rows, client, runId), unmount: root.unmount,
      render: async (selected, key = 0) => {
        if (!served) { served = true; await h.serve(); }
        await act(async () => { root.render(createElement(Probe, { selected, key })); await new Promise(resolve => setTimeout(resolve, 0)); });
      },
    };
    const bootstrap = servedBootstrap ?? FIXTURE_BOOTSTRAP;
    const epoch = { client, bootstrap };
    const catalog = servedBootstrap === undefined ? [] : buildWorkflowCatalog(launchWorkflows(bootstrap.workflows), undefined, bootstrap.featureAvailability);
    const scope = Object.freeze({ actorId: "local-operator", client, authority: epoch, dayRequest: {} });
    const day = at.slice(0, 10);
    let activeScope: CommandExecutionScope = scope;
    const binding: DashboardCommandBinding = {
      scope, executor: new CommandExecutor(() => activeScope), feedback: outcome => { h.outcomes.push(outcome); },
      authority: { epoch, catalog, now: () => at, today: day, day, selection: { route: { start: false }, workflowId: "separations" },
        dayState: { queueRowRevision: () => undefined, subscribeQueueRows: () => () => undefined,
          subscribePublications: () => () => undefined, request: scope.dayRequest, day: { state: "loaded", value: FIXTURE_DAY_WIRE },
          connection: { state: "live" }, rows, refresh: () => { h.refreshed++; } } },
    };
    function Probe({ selected }: { selected: LogSelection }) {
      const actorId = h.actorId ?? scope.actorId, dayRequest = h.dayRequest ?? scope.dayRequest;
      if (activeScope.actorId !== actorId || activeScope.dayRequest !== dayRequest) activeScope = { ...scope, actorId, dayRequest };
      const dayState = binding.authority.dayState;
      const active = { ...binding, scope: activeScope, authority: { ...binding.authority, catalog: h.catalog ?? catalog, dayState: { ...dayState, day: h.day ?? dayState.day, request: dayRequest,
        queueRowRevision: (id: string) => id === selected.row.runId ? selected.row.rowRevision : undefined } } };
      h.state = useRunWiring(client, selected, active, confirm);
      return renderLogs ? createElement(TooltipProvider, { children: createElement(DashboardClientProvider, { client, children: createElement(DashboardCommandBindingProvider, { binding: active,
        children: createElement(LogSample, { selection: selected }) }) }) }) : null;
    }
    return h;
  };
}

export function mountRunWiring() {
  const openRoot = runWiringRoots({ animationFrames: true });
  return async (element: ReturnType<typeof createElement>) => {
    const root = openRoot();
    await act(async () => root.render(element));
    return root;
  };
}

type GateBindingOptions = Pick<DashboardClient, "executeCommand"> & {
  runDetail?: DashboardClient["runDetail"];
  gateForRun?: (runId: string) => IdentityGateDetailWire;
  logsForRun?: (runId: string) => ReturnType<typeof page>;
  feedback?: DashboardCommandBinding["feedback"];
  refresh?: DashboardCommandBinding["authority"]["dayState"]["refresh"];
};

function bindGate(
  base: ReturnType<typeof commandBindingFixture>,
  initial: { open: ReturnType<typeof openIdentityGate>; gate: IdentityGateDetailWire },
  options: GateBindingOptions,
) {
  const { runDetail = async () => initial.open, gateForRun = () => initial.gate, logsForRun = () => page(),
    feedback = base.binding.feedback, refresh = base.binding.authority.dayState.refresh, executeCommand } = options;
  const client: DashboardClient = { ...base.client, runDetail, executeCommand,
    runSection: async (runId, section) => RunDetailSectionResponseSchema.parse(section === "logs"
      ? { section: "logs", payload: logsForRun(runId) }
      : { section: "identity-gate", payload: { state: "available", value: gateForRun(runId) } }),
  };
  const scope = { ...base.binding.scope, client };
  const binding: DashboardCommandBinding = { ...base.binding, scope, executor: new CommandExecutor(() => scope), feedback,
    authority: { ...base.binding.authority, epoch: { ...base.binding.authority.epoch, client }, dayState: { ...base.binding.authority.dayState, refresh } },
  };
  return {
    client, scope, binding,
    serve: (runId = RUN) => serveRows(binding.authority.dayState.rows, client, runId),
    panel: (selected: LogSelection, activeBinding = binding, key?: string) => bound(client, activeBinding, selected, key),
  };
}

export function mountedGateHarness(mount = mountRunWiring()) {
  return (mode: "ONE_CLICK" | "CHOOSE", selected = gateSelection()) => {
    const fixtures = runIdentityFixtures(selected.row.runId);
    const gate = fixtures.gateDetail(fixtures[mode]);
    const open = openIdentityGate(selected, gate.label);
    const base = commandBindingFixture();
    return { fixtures, gate, selected, open, mount, bind: (options: GateBindingOptions) => bindGate(base, { gate, open }, options) };
  };
}
