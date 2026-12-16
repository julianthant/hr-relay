import assert from "node:assert/strict";
import { createElement, type ComponentProps } from "react";
import { TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { DashboardClientProvider, DashboardCommandBindingProvider } from "../../../../src/dashboard/state/client-context.js";
import { LogSample } from "../../../../src/dashboard/surfaces/run-detail/logs/log-sample.js";
import { FIXTURE_DAY_WIRE } from "../../fixtures/dashboard/fixture-queue.js";
import { FIXTURE_BOOTSTRAP } from "../../fixtures/dashboard/fixture-bootstrap.js";
import { NOW } from "../../fixtures/phase1c-contract-fixtures.js";
import { FrontendBootstrapWireSchema } from "../../../../src/models/dashboard/bootstrap.js";
import { DashboardDayWireSchema } from "../../../../src/models/dashboard/projection.js";
import { serverLocalDay } from "../../../../src/dashboard/surfaces/shell/date-navigation-model.js";
import { CommandExecutor } from "../../../../src/dashboard/app/commands/command-executor.js";
import type { DashboardCommandBinding } from "../../../../src/dashboard/app/dashboard-app-model.js";
import { WireErrorSchema } from "../../../../src/models/dashboard/primitives.js";
import type { LogSelection } from "../../../../src/dashboard/surfaces/run-detail/logs/log-selection-model.js";
import { createRowStore, type DashboardClient, type RowStore, type RowStoreWriter } from "../../../../src/dashboard/client/index.js";
import type { RunPanel } from "../../../../src/models/dashboard/subscription.js";
import { serveRunPanel } from "./serve-run-panel.js";
import { clientFor } from "../../fixtures/dashboard/run-wiring-logs-fixtures.js";

const writers = new WeakMap<RowStore, RowStoreWriter>();
export function openStore(): RowStoreWriter {
  const writer = createRowStore();
  writers.set(writer, writer);
  return writer;
}
export function serveRows(rows: RowStore, client: Parameters<typeof serveRunPanel>[1], runId: string, panel?: RunPanel) {
  const writer = writers.get(rows);
  assert.ok(writer, "the binding's row store was not made by the fixture");
  return serveRunPanel(writer, client, runId, { panel });
}
export function commandBindingFixture() {
  const client = clientFor(() => { throw new Error("unprovided Logs fixture read"); });
  const bootstrap = FrontendBootstrapWireSchema.parse({ ...FIXTURE_BOOTSTRAP, serverClock: { ...FIXTURE_BOOTSTRAP.serverClock, now: NOW, zone: "America/Los_Angeles" } });
  const epoch = Object.freeze({ client, bootstrap });
  const day = serverLocalDay(bootstrap.serverClock);
  const dayWire = DashboardDayWireSchema.parse({ ...FIXTURE_DAY_WIRE, day });
  const request = Object.freeze({ client, day, epoch, revision: 0 });
  const scope = Object.freeze({ actorId: "local-operator", client, authority: epoch, dayRequest: request });
  const binding: DashboardCommandBinding = { scope, executor: new CommandExecutor(() => scope), feedback: () => undefined,
    authority: { epoch, catalog: [], now: () => bootstrap.serverClock.now, today: day, day,
      dayState: { rows: openStore(), queueRowRevision: () => undefined, subscribeQueueRows: () => () => undefined,
        subscribePublications: () => { throw new Error("fixture publications are not served"); }, request,
        day: { state: "loaded", value: dayWire }, connection: { state: "connecting" }, refresh: () => undefined },
      selection: { route: { start: false }, workflowId: "launch-proof" } } };
  return { client, binding };
}
export const TipClient = (props: ComponentProps<typeof DashboardClientProvider>) => createElement(TooltipProvider, null, createElement(DashboardClientProvider, props));
export const bound = (client: DashboardClient, binding: DashboardCommandBinding, selected: LogSelection, key?: string) => createElement(TipClient, { client,
  children: createElement(DashboardCommandBindingProvider, { binding, children: createElement(LogSample, { selection: selected, key }) }) });
export const refused = (code: string, retryable: boolean) => ({ state: "refused" as const, error: WireErrorSchema.parse({ state: "error", code, message: "private native mismatch", retryable }) });
export const unreadable = () => { const reads: string[] = []; return { reads, client: clientFor(path => { reads.push(path); throw new Error("the panel is streamed; no read is made"); }) }; };
