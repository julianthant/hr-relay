import type { NotificationWire } from "../../../../src/models/dashboard/notification-wire.js";
import { DashboardClientError, type DashboardClient, type RowStoreWriter } from "../../../../src/dashboard/client/index.js";
import { WireErrorSchema } from "../../../../src/models/dashboard/primitives.js";
import { ActorIdSchema } from "../../../../src/rules/identity/ids.js";
import { runPanelSnapshot } from "../../../../src/dashboard/state/run-log-adapter.js";
import type { RunPanel } from "../../../../src/models/dashboard/subscription.js";
import { addLogPage, joinLogPages, type NotePage } from "../../../../src/dashboard/surfaces/run-detail/logs-model.js";

type PanelReads = Pick<DashboardClient, "runDetail" | "runSection">;
const PANEL_SECTIONS = ["captures", "identity-gate", "parked-write", "failure", "workbook-writes"];

export function snapshotOfPanel(panel: Extract<RunPanel, { state: "available" }>) {
  return runPanelSnapshot({ ...panel.detail.header, rowRevision: panel.detail.rowRevision }, panel);
}

export function panelLogs({ rows, notes: _notes, ...page }: NotePage) {
  if (rows === undefined) throw new Error("fixture panel requires log rows");
  return { ...page, rows };
}

export async function readRunPanel(client: PanelReads, runId: string): Promise<Extract<RunPanel, { state: "available" }>> {
  const signal = new AbortController().signal;
  const detail = await client.runDetail(runId, signal);
  const first = await client.runSection(runId, "logs", { signal });
  if (first.section !== "logs") throw new Error("fixture logs section expected");
  const pages = [first.payload];
  for (let logs = first.payload; logs.nextCursor.state === "present"; logs = pages[pages.length - 1]) {
    const cursor = logs.nextCursor.value;
    const next = await client.runSection(runId, "logs", { cursor, signal });
    if (next.section !== "logs") throw new Error("fixture logs section expected");
    addLogPage(pages, cursor, next.payload);
  }
  const sections = await Promise.all(detail.availableSections.filter(name => PANEL_SECTIONS.includes(name)
    && (name !== "captures" || detail.captures?.state === "available")).map(name => client.runSection(runId, name, { signal })));
  return { state: "available", detail, logs: panelLogs(joinLogPages(pages)), sections };
}

export async function serveRunPanel(rows: RowStoreWriter, client: PanelReads, runId: string, {
  panel, rowRevision,
}: { panel?: RunPanel | undefined; rowRevision?: (runId: string) => number | undefined } = {}): Promise<void> {
  rows.open(runId);
  rows.apply([{ model: "run-panel", key: runId as never, value: panel ?? await readRunPanel(client, runId) }], rowRevision);
}

export function serveReadyNotificationStatus(rows: RowStoreWriter | undefined): void {
  rows?.apply([{ model: "notification-status", key: ActorIdSchema.parse("local-operator"), value: { state: "available", value: { state: "ready", pending: 0 } } }]);
}

export function serveNotificationList(rows: RowStoreWriter | undefined, notices: readonly NotificationWire[]): void {
  rows?.apply([{ model: "notification-list", key: ActorIdSchema.parse("local-operator"), value: { state: "available", value: [...notices] } }]);
}

type DaySubscription = ReturnType<DashboardClient["subscribeDay"]>;

export function streamingRunPanel(input: Parameters<DashboardClient["subscribeDay"]>[0], client: PanelReads): DaySubscription {
  const stream = (run: string | undefined): void => {
    input.rows?.open(run);
    const rows = input.rows;
    if (rows === undefined || run === undefined) return;
    void serveRunPanel(rows, client, run).catch((cause: unknown) => {
      const error = WireErrorSchema.parse({ state: "error", code: "DASHBOARD_READ_FAILED", message: "fixture panel read failed",
        retryable: !(cause instanceof DashboardClientError) || cause.retryable });
      rows.apply([{ model: "run-panel", key: run as never, value: { state: "refused", error } }]);
    });
  };
  serveReadyNotificationStatus(input.rows);
  stream(input.run);
  return { select: stream, close: () => undefined };
}
