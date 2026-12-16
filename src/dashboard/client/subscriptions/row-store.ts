import { runTimelineOwnerResolver } from "../../../rules/runs/run-timeline-owner.js";
import type { RunNotesEnvelope, RunPanel, StreamRow } from "../../../models/dashboard/subscription.js";
import type { z } from "zod";
import type { NotificationObservationStatusSchema } from "../../../models/notifications/notifications.js";
import type { EditableSettingsWire } from "../../../models/dashboard/settings-editor.js";
import { upsertListedRow, type NotificationWire } from "../../../models/dashboard/notification-wire.js";

type NotificationObservationStatus = z.infer<typeof NotificationObservationStatusSchema>;
export type HeldNotificationStatus = Readonly<{ status?: NotificationObservationStatus; unavailable: boolean; stale?: true }>;
type HeldNotificationList = Readonly<{ rows?: readonly NotificationWire[]; unavailable: boolean; stale?: true }>;
export type HeldSettings = Readonly<{ document?: EditableSettingsWire; unavailable: boolean }>;

export interface RowStore {
  runPanel(runId: string): RunPanel | undefined;
  deliveredBehindRow(panel: RunPanel): boolean;
  notificationStatus(): HeldNotificationStatus | undefined;
  notificationList(actorId: string): HeldNotificationList | undefined;
  settings(): HeldSettings | undefined;
  subscribe(listener: () => void): () => void;
}

export interface RowStoreWriter extends RowStore {
  apply(rows: readonly StreamRow[], rowRevision?: (runId: string) => number | undefined): void;
  applyRunNotes(update: RunNotesEnvelope): void;
  applyNotification(row: NotificationWire): void;
  reset(): void;
  reopened(): void;
  open(runId: string | undefined): void;
}

type CommittedNote = RunNotesEnvelope["notes"][number];
type RowRevision = ((runId: string) => number | undefined) | undefined;
interface RowStoreState {
  readonly panels: Map<string, RunPanel>;
  readonly committedNotes: Map<number, CommittedNote>;
  readonly behind: WeakSet<RunPanel>;
  readonly listeners: Set<() => void>;
  openRun: string | undefined;
  panelBase: RunPanel | undefined;
  status: HeldNotificationStatus | undefined;
  inbox: { actorId: string; list: HeldNotificationList } | undefined;
  settings: HeldSettings | undefined;
}

function notify(state: RowStoreState): void {
  for (const listener of [...state.listeners]) listener();
}

function withCommittedNotes(state: RowStoreState, panel: RunPanel): RunPanel {
  const { committedNotes } = state;
  if (panel.state !== "available" || panel.logsPosition === undefined || panel.logs.rows === undefined || committedNotes.size === 0) return panel;
  const resolveOwner = runTimelineOwnerResolver(panel.detail.timeline.steps);
  const rows = [...panel.logs.rows], notes = [...panel.logs.notes];
  for (const note of [...committedNotes.values()].sort((left, right) => left.native.order - right.native.order)) {
    const { native } = note;
    if (native.order <= panel.logsPosition || native.traceId !== panel.detail.header.traceId) {
      committedNotes.delete(native.order);
      continue;
    }
    const { nodeId } = native;
    if (native.attempt > panel.detail.header.attempt || (nodeId !== undefined && resolveOwner(nodeId).kind !== "owned")) continue;
    const projected = { ...note, sequence: rows.length };
    rows.push({ kind: "note", native, logId: note.noteId, sequence: projected.sequence, note: projected });
    notes.push(projected);
  }
  if (rows.length === panel.logs.rows.length) return panel;
  const updated = { ...panel, logs: { ...panel.logs, rows, notes } };
  if (state.behind.has(panel)) state.behind.add(updated);
  return updated;
}

function applySettingsRow(state: RowStoreState, row: Extract<StreamRow, { model: "settings" }>): boolean {
  const held = state.settings?.document;
  if (row.value.state === "available" && held !== undefined && row.value.value.revision < held.revision) return false;
  state.settings = row.value.state === "available" ? { document: row.value.value, unavailable: false }
    : { ...(held === undefined ? {} : { document: held }), unavailable: true };
  return true;
}

function applyPanelRow(state: RowStoreState, row: Extract<StreamRow, { model: "run-panel" }>, rowRevision: RowRevision): boolean {
  if (row.key !== state.openRun) return false;
  const revision = rowRevision?.(row.key);
  if (row.value.state === "available" && revision !== undefined && row.value.detail.rowRevision < revision) state.behind.add(row.value);
  state.panelBase = row.value;
  state.panels.set(row.key, withCommittedNotes(state, row.value));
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
    const held = state.inbox?.actorId === row.key ? state.inbox.list.rows : undefined;
    state.inbox = { actorId: row.key, list: row.value.state === "available" ? { rows: row.value.value, unavailable: false }
      : { ...(held === undefined ? {} : { rows: held }), unavailable: true } };
    return true;
  }
  if (row.model === "settings") return applySettingsRow(state, row);
  return applyPanelRow(state, row, rowRevision);
}

function applyRows(state: RowStoreState, rows: readonly StreamRow[], rowRevision: RowRevision): void {
  let changed = false;
  for (const row of rows) changed = applyRow(state, row, rowRevision) || changed;
  if (changed) notify(state);
}

function applyRunNotes(state: RowStoreState, { runId, notes }: RunNotesEnvelope): void {
  if (runId !== state.openRun) return;
  for (const note of notes) state.committedNotes.set(note.native.order, note);
  if (state.panelBase === undefined) return;
  const panel = withCommittedNotes(state, state.panelBase);
  if (panel === state.panels.get(runId)) return;
  state.panels.set(runId, panel);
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

function resetRows(state: RowStoreState): void {
  if (state.panels.size === 0 && state.committedNotes.size === 0 && state.status === undefined && state.inbox === undefined && state.settings === undefined) return;
  state.panels.clear();
  state.committedNotes.clear();
  Object.assign(state, { panelBase: undefined, status: undefined, inbox: undefined, settings: undefined });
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
    state.panelBase = undefined;
  }
  state.openRun = runId;
  const stale = [...state.panels.keys()].filter(key => key !== runId);
  for (const key of stale) state.panels.delete(key);
  if (stale.length > 0) notify(state);
}

export function createRowStore(): RowStoreWriter {
  const state: RowStoreState = {
    panels: new Map(), committedNotes: new Map(), behind: new WeakSet(), listeners: new Set(),
    openRun: undefined, panelBase: undefined, status: undefined, inbox: undefined, settings: undefined,
  };
  return {
    runPanel: (runId) => state.panels.get(runId),
    deliveredBehindRow: (panel) => state.behind.has(panel),
    notificationStatus: () => state.status,
    notificationList: actorId => state.inbox?.actorId === actorId ? state.inbox.list : undefined,
    settings: () => state.settings,
    subscribe: (listener) => {
      state.listeners.add(listener);
      return () => { state.listeners.delete(listener); };
    },
    apply: (rows, rowRevision) => applyRows(state, rows, rowRevision),
    applyRunNotes: update => applyRunNotes(state, update),
    applyNotification: row => applyNotification(state, row),
    reset: () => resetRows(state),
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
