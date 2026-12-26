import type { AssistantChanges, RunNotesEnvelope, RunPanel, StreamRow } from "../../../models/dashboard/subscription.js";
import type { z } from "zod";
import type { NotificationObservationStatusSchema } from "../../../models/notifications/notifications.js";
import type { EditableSettingsWire } from "../../../models/dashboard/settings-editor.js";
import { upsertListedRow, type NotificationWire } from "../../../models/dashboard/notification-wire.js";
import { applySettingsRow, type HeldSettings } from "./settings-row.js";
import { appendNotes, withCommittedNotes, type PanelNotes } from "./run-panel-notes.js";

type NotificationObservationStatus = z.infer<typeof NotificationObservationStatusSchema>;
export type HeldNotificationStatus = Readonly<{ status?: NotificationObservationStatus; unavailable: boolean; stale?: true }>;
type HeldNotificationList = Readonly<{ rows?: readonly NotificationWire[]; unavailable: boolean; stale?: true }>;

export interface RowStore {
  runPanel(runId: string): RunPanel | undefined;
  deliveredBehindRow(panel: RunPanel): boolean;
  refusedAgain(runId: string): boolean;
  logsConfirmed(runId: string): boolean;
  uncheckedPanel(runId: string): AvailablePanel | undefined;
  confirmLogs(runId: string, panel: AvailablePanel): void;
  notificationStatus(): HeldNotificationStatus | undefined;
  notificationList(actorId: string): HeldNotificationList | undefined;
  settings(): HeldSettings | undefined;
  assistantChanges(): AssistantChanges | undefined;
  subscribe(listener: () => void): () => void;
}
export interface RowStoreWriter extends RowStore {
  apply(rows: readonly StreamRow[], rowRevision?: (runId: string) => number | undefined): void;
  applyRunNotes(update: RunNotesEnvelope): void;
  applyNotification(row: NotificationWire): void;
  reset(keepLogs?: true): void;
  reopened(): void;
  open(runId: string | undefined): void;
}
const FINAL_REFUSALS: ReadonlySet<string> = new Set(["LOGS_IDENTITY_REFUSED", "TARGET_NOT_FOUND"]);
type AvailablePanel = Extract<RunPanel, { state: "available" }>;
type RowRevision = ((runId: string) => number | undefined) | undefined;
interface RowStoreState extends PanelNotes {
  readonly panels: Map<string, RunPanel>;
  readonly refusedRuns: Set<string>;
  readonly unconfirmedRuns: Set<string>;
  readonly listeners: Set<() => void>;
  openRun: string | undefined;
  panelBase: RunPanel | undefined;
  unchecked: AvailablePanel | undefined;
  recoverableRun?: string | undefined;
  status: HeldNotificationStatus | undefined;
  inbox: { actorId: string; list: HeldNotificationList } | undefined;
  settings: HeldSettings | undefined;
  assistant: AssistantChanges | undefined;
}

function notify(state: RowStoreState): void {
  for (const listener of [...state.listeners]) listener();
}

function awaitCheck(state: RowStoreState, runId: string, panel: RunPanel): void {
  if (panel.state === "refused" && !FINAL_REFUSALS.has(panel.error.code)) return;
  state.unconfirmedRuns.add(runId);
  if (runId === state.openRun) state.unchecked = panel.state === "available" ? panel : undefined;
}

function applyPanelRow(state: RowStoreState, row: Extract<StreamRow, { model: "run-panel" }>, rowRevision: RowRevision): boolean {
  if (row.key !== state.openRun) {
    awaitCheck(state, row.key, row.value);
    return false;
  }
  const revision = rowRevision?.(row.key);
  if (row.value.state === "available" && revision !== undefined && row.value.detail.rowRevision < revision) state.behind.add(row.value);
  if (row.value.state === "available") state.refusedRuns.delete(row.key);
  else if (state.panelBase?.state === "refused") state.refusedRuns.add(row.key);
  state.recoverableRun = undefined;
  state.panelBase = row.value;
  const panel = withCommittedNotes(state, row.value);
  state.panels.set(row.key, panel);
  awaitCheck(state, row.key, panel);
  return true;
}

function applyRow(state: RowStoreState, row: StreamRow, rowRevision: RowRevision): boolean {
  if (row.model === "notification-status") {
    const { status } = state;
    state.status = row.value.state === "available" ? { status: row.value.value, unavailable: false }
      : { ...(status?.status === undefined ? {} : { status: status.status }), unavailable: true };
    return true;
  }
  if (row.model === "notification-list") {
    const held = state.inbox?.actorId === row.key && !state.inbox.list.unavailable ? state.inbox.list.rows : undefined;
    state.inbox = { actorId: row.key, list: row.value.state === "available" ? { rows: row.value.value, unavailable: false }
      : { ...(held === undefined ? {} : { rows: held }), unavailable: true } };
    return true;
  }
  if (row.model === "settings") return applySettingsRow(state, row);
  if (row.model === "assistant") {
    if (row.value.state === "available") state.assistant = row.value.value;
    return row.value.state === "available";
  }
  return applyPanelRow(state, row, rowRevision);
}

function applyRows(state: RowStoreState, rows: readonly StreamRow[], rowRevision: RowRevision): void {
  let changed = false;
  for (const row of rows) changed = applyRow(state, row, rowRevision) || changed;
  if (changed) notify(state);
}

function applyRunNotes(state: RowStoreState, { runId, notes }: RunNotesEnvelope): void {
  if (runId !== state.openRun) return;
  const current = state.panels.get(runId);
  const panel = appendNotes(state, state.panelBase, current, notes);
  if (panel === undefined || panel === current) return;
  if (!state.unconfirmedRuns.has(runId)) state.recoverableRun = runId;
  state.panels.set(runId, panel);
  awaitCheck(state, runId, panel);
  notify(state);
}

function applyNotification(state: RowStoreState, row: NotificationWire): void {
  const { inbox } = state;
  if (inbox?.actorId !== row.actorId || inbox.list.rows === undefined) return;
  const rows = upsertListedRow(inbox.list.rows, row);
  if (rows === inbox.list.rows) return;
  state.inbox = { actorId: inbox.actorId, list: { ...inbox.list, rows } };
  notify(state);
}

function resetRows(state: RowStoreState, keepLogs?: true): void {
  if (state.panels.size === 0 && state.committedNotes.size === 0 && state.status === undefined && state.inbox === undefined && state.settings === undefined && state.assistant === undefined) return;
  if (keepLogs && state.recoverableRun !== undefined) state.unconfirmedRuns.delete(state.recoverableRun);
  state.panels.clear();
  state.committedNotes.clear();
  Object.assign(state, { panelBase: undefined, unchecked: undefined, recoverableRun: undefined, status: undefined, inbox: undefined, settings: undefined, assistant: undefined });
  notify(state);
}

function markReopened(state: RowStoreState): void {
  const { status, inbox } = state;
  const statusChanged = status !== undefined && status.stale !== true;
  const listChanged = inbox !== undefined && inbox.list.stale !== true;
  if (status !== undefined && statusChanged) state.status = { ...status, stale: true };
  if (inbox !== undefined && listChanged) state.inbox = { actorId: inbox.actorId, list: { ...inbox.list, stale: true } };
  if (statusChanged || listChanged) notify(state);
}

function openRun(state: RowStoreState, runId: string | undefined): void {
  if (runId !== state.openRun) {
    state.committedNotes.clear();
    Object.assign(state, { panelBase: undefined, unchecked: undefined, recoverableRun: undefined });
  }
  state.openRun = runId;
  const stale = [...state.panels.keys()].filter(key => key !== runId);
  for (const key of stale) state.panels.delete(key);
  if (stale.length > 0) notify(state);
}

export function createRowStore(unconfirmedRuns = new Set<string>(), refusedRuns = new Set<string>()): RowStoreWriter {
  const state: RowStoreState = {
    unconfirmedRuns, refusedRuns, panels: new Map(), committedNotes: new Map(), behind: new WeakSet(), listeners: new Set(),
    openRun: undefined, panelBase: undefined, unchecked: undefined, status: undefined, inbox: undefined, settings: undefined, assistant: undefined,
  };
  return {
    runPanel: (runId) => state.panels.get(runId),
    deliveredBehindRow: (panel) => state.behind.has(panel),
    refusedAgain: (runId) => refusedRuns.has(runId),
    logsConfirmed: runId => !state.unconfirmedRuns.has(runId),
    uncheckedPanel: runId => runId === state.openRun && state.unconfirmedRuns.has(runId) ? state.unchecked : undefined,
    confirmLogs: (runId, panel) => { if (runId === state.openRun && state.unchecked === panel) state.unconfirmedRuns.delete(runId); },
    notificationStatus: () => state.status,
    notificationList: actorId => state.inbox?.actorId === actorId ? state.inbox.list : undefined,
    settings: () => state.settings,
    assistantChanges: () => state.assistant,
    subscribe: (listener) => {
      state.listeners.add(listener);
      return () => { state.listeners.delete(listener); };
    },
    apply: (rows, rowRevision) => applyRows(state, rows, rowRevision),
    applyRunNotes: update => applyRunNotes(state, update),
    applyNotification: row => applyNotification(state, row),
    reset: keepLogs => resetRows(state, keepLogs),
    reopened: () => markReopened(state),
    open: (runId) => openRun(state, runId),
  };
}

export const SETTINGS_ROW_WAIT_MS = 10_000;
export function settingsRowAt(rows: RowStore | undefined, revision: number,
  stopped: () => boolean = () => false, recheck?: Set<() => void>): Promise<EditableSettingsWire> {
  return new Promise((resolve, reject) => {
    const finish = (settle: () => void): void => { clearTimeout(timer); unsubscribe?.(); recheck?.delete(check); settle(); };
    const check = (): void => {
      const held = rows?.settings();
      if (held?.unavailable === true) finish(() => reject(new Error("settings-row-unavailable")));
      else if (held?.document !== undefined && held.document.revision >= revision) { const document = held.document; finish(() => resolve(document)); }
      else if (rows === undefined || stopped()) finish(() => reject(new Error("settings-row-stream-stopped")));
    };
    const timer = setTimeout(() => finish(() => reject(new Error("settings-row-wait-expired"))), SETTINGS_ROW_WAIT_MS);
    recheck?.add(check);
    const unsubscribe = rows?.subscribe(check);
    check();
  });
}
