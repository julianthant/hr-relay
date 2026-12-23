import { StreamRowSchema, type AssistantChanges, type StreamRow } from "../../../../models/dashboard/subscription.js";
import type { NotificationWire } from "../../../../models/dashboard/notification-wire.js";
import type { EditableSettingsWire } from "../../../../models/dashboard/settings-editor.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../rules/identity/ids.js";
import { DashboardSnapshotOvertakenError } from "../../../runs/commands/refusals.js";
import type { NotificationObservationStatus } from "../../../runs/notifications/observation.js";
import type { RowsOf, RunPanelRow, StreamOutbox as Subscriber, SyncRead, SyncRowModel } from "./stream-outbox.js";
import { ROW_READ_DEADLINE_MS, ROW_RETRY_MS, type StreamRowContext } from "./stream-run-panel.js";
import { readFailed, recordReadFailure, type ReadFailureCause } from "./stream-read-diagnostics.js";

export type InboxPosition = Readonly<{ generation: number; seq: number }>;
type PositionedList = { rows: NotificationWire[]; position: InboxPosition | undefined };

export interface StreamSyncRowSources {
  readonly notificationStatus?: {
    readonly read: () => NotificationObservationStatus | Promise<NotificationObservationStatus>;
    readonly onChange: (listener: () => void) => () => void;
  };
  readonly notificationList?: {
    readonly read: () => NotificationWire[] | Promise<NotificationWire[]>;
    readonly onChange: (listener: () => void) => () => void;
    readonly readPositioned?: (signal?: AbortSignal) => Promise<PositionedList>;
    readonly notePublication?: (row: NotificationWire) => void;
  };
  readonly settings?: {
    readonly read: () => EditableSettingsWire | Promise<EditableSettingsWire>;
    readonly onChange: (listener: () => void) => () => void;
  };
  readonly assistantChanges?: {
    readonly read: () => AssistantChanges;
    readonly onChange: (listener: () => void) => () => void;
  };
}

interface SyncRowSource {
  readonly model: SyncRowModel;
  readonly read: () => unknown;
  readonly unavailable: () => StreamRow;
  readonly owed: Set<Subscriber>;
  readonly dispatched: Map<Subscriber, number>;
  reads: number;
  retry: (() => void) | undefined;
  dispose: (() => void) | undefined;
}

function defaultSchedule(delayMs: number, task: () => void): () => void {
  const timer = setTimeout(task, delayMs);
  timer.unref();
  return () => clearTimeout(timer);
}

function rowOf<Value>(value: Value | Promise<Value>, row: (value: Value) => StreamRow): StreamRow | Promise<StreamRow> {
  return value instanceof Promise ? value.then(row) : row(value);
}

export class StreamSyncRows {
  readonly #context: StreamRowContext;
  readonly #schedule: NonNullable<StreamRowContext["schedule"]>;
  #readInbox?: NonNullable<StreamSyncRowSources["notificationList"]>["readPositioned"];
  readonly #syncRows: SyncRowSource[] = [];

  constructor(context: StreamRowContext) {
    this.#context = context;
    this.#schedule = context.schedule ?? defaultSchedule;
  }

  subscribe(sources: StreamSyncRowSources): void {
    const status = sources.notificationStatus;
    if (status !== undefined) this.#addSyncRow("notification-status", status.onChange,
      () => rowOf(status.read(), value => ({ model: "notification-status", key: LOCAL_OPERATOR_ACTOR_ID, value: { state: "available", value } })),
      () => ({ model: "notification-status", key: LOCAL_OPERATOR_ACTOR_ID, value: { state: "unavailable", error: readFailed() } }));
    const list = sources.notificationList;
    this.#readInbox = list?.readPositioned;
    if (list !== undefined) this.#addSyncRow("notification-list", list.onChange,
      () => rowOf(list.read(), value => ({ model: "notification-list", key: LOCAL_OPERATOR_ACTOR_ID, value: { state: "available", value } })),
      () => ({ model: "notification-list", key: LOCAL_OPERATOR_ACTOR_ID, value: { state: "unavailable", error: readFailed() } }));
    const settings = sources.settings;
    if (settings !== undefined) this.#addSyncRow("settings", settings.onChange,
      () => rowOf(settings.read(), value => ({ model: "settings", key: "editable", value: { state: "available", value } })),
      () => ({ model: "settings", key: "editable", value: { state: "unavailable", error: readFailed() } }));
    const assistant = sources.assistantChanges;
    if (assistant !== undefined) this.#addSyncRow("assistant", assistant.onChange,
      () => ({ model: "assistant", key: "chats", value: { state: "available", value: assistant.read() } }),
      () => ({ model: "assistant", key: "chats", value: { state: "unavailable", error: readFailed() } }));
  }

  async handoffInbox(signal: AbortSignal) {
    if (this.#readInbox === undefined) return undefined;
    const owner = new AbortController();
    const read = AbortSignal.any([signal, owner.signal]);
    const expired = Promise.withResolvers<undefined>();
    read.addEventListener("abort", () => expired.resolve(undefined), { once: true });
    const start = this.#context.clock.monotonicMs();
    const cancel = this.#schedule(ROW_READ_DEADLINE_MS, () => owner.abort());
    try {
      const result = await Promise.race([this.#readInbox(read), expired.promise]);
      if (signal.aborted) return undefined;
      if (result === undefined || this.#context.clock.monotonicMs() - start >= ROW_READ_DEADLINE_MS) {
        recordReadFailure(this.#context.readDiagnostics, { area: "notification-list", fallback: "ROW_READ_DEADLINE_EXCEEDED" });
        return undefined;
      }
      const row = StreamRowSchema.parse({ model: "notification-list", key: LOCAL_OPERATOR_ACTOR_ID,
        value: { state: "available", value: result.rows } });
      return { row, position: result.position };
    } catch (error) {
      recordReadFailure(this.#context.readDiagnostics, { area: "notification-list", fallback: "ROW_REFUSAL_UNDESCRIBED", error });
      throw new DashboardSnapshotOvertakenError();
    } finally {
      cancel();
      owner.abort();
    }
  }

  close(): void {
    for (const source of this.#syncRows) {
      source.dispose?.();
      source.owed.clear();
      this.#armSyncRetry(source);
    }
  }

  forget(subscriber: Subscriber): void {
    for (const source of this.#syncRows) {
      source.dispatched.delete(subscriber);
      if (source.owed.delete(subscriber)) this.#armSyncRetry(source);
    }
  }

  #addSyncRow(model: SyncRowModel, onChange: (listener: () => void) => () => void, read: () => unknown, unavailable: () => StreamRow): void {
    const source: SyncRowSource = { model, read, unavailable, owed: new Set(), dispatched: new Map(), reads: 0, retry: undefined, dispose: undefined };
    this.#syncRows.push(source);
    source.dispose = onChange(() => this.#publishSyncRow(source));
  }

  readFor(recipients: readonly Subscriber[], inboxRecipients = recipients): Pick<RowsOf, "rows" | "sync"> {
    const rows: StreamRow[] = [], sync: SyncRead[] = [];
    for (const source of this.#syncRows) {
      const read = this.#syncRowOf(source, source.model === "notification-list" ? inboxRecipients : recipients);
      if (read === undefined) continue;
      if ("settled" in read) sync.push(read);
      else rows.push(read);
    }
    return { rows, sync };
  }

  #syncRowOf(source: SyncRowSource, recipients: readonly Subscriber[]): StreamRow | SyncRead | undefined {
    if (recipients.length === 0) return undefined;
    const seq = ++source.reads;
    for (const recipient of recipients) source.dispatched.set(recipient, seq);
    let value: unknown;
    try {
      value = source.read();
    } catch (error) {
      return this.#admitSyncRow(source, recipients, this.#unavailableRow(source, "ROW_REFUSAL_UNDESCRIBED", error), seq);
    }
    if (!(value instanceof Promise)) return this.#admitSyncRow(source, recipients, this.#syncRowValue(source, value), seq);
    const read: SyncRead = { model: source.model, owners: new Set(recipients), settled: false };
    const startedAt = this.#context.clock.monotonicMs();
    const settle = (row: () => StreamRow): void => {
      if (read.settled) return;
      read.settled = true;
      cancelDeadline();
      const owners = [...read.owners].filter(owner => owner.isOpen && this.#context.subscribers.has(owner));
      read.row = this.#admitSyncRow(source, owners, row(), seq);
      for (const owner of read.owners) owner.deliver();
    };
    const deadline = (): StreamRow => this.#unavailableRow(source, "ROW_READ_DEADLINE_EXCEEDED");
    const cancelDeadline = this.#schedule(ROW_READ_DEADLINE_MS, () => { settle(deadline); });
    value.then(
      (answered: unknown) => { settle(this.#context.clock.monotonicMs() - startedAt >= ROW_READ_DEADLINE_MS ? deadline : () => this.#syncRowValue(source, answered)); },
      (error: unknown) => { settle(() => this.#unavailableRow(source, "ROW_REFUSAL_UNDESCRIBED", error)); },
    );
    return read;
  }

  #syncRowValue(source: SyncRowSource, value: unknown): StreamRow {
    const parsed = StreamRowSchema.safeParse(value);
    return parsed.success && parsed.data.model === source.model ? parsed.data : this.#unavailableRow(source, "SCHEMA_INVALID");
  }

  #unavailableRow(source: SyncRowSource, fallback: ReadFailureCause, error?: unknown): StreamRow {
    recordReadFailure(this.#context.readDiagnostics, { area: source.model, fallback, error });
    return source.unavailable();
  }

  #admitSyncRow(source: SyncRowSource, recipients: readonly Subscriber[], row: StreamRow, seq: number): StreamRow {
    if (row.value.state !== "unavailable") {
      for (const subscriber of source.owed) if (!subscriber.isOpen || !this.#context.subscribers.has(subscriber)) source.owed.delete(subscriber);
      const behind = [...source.owed].filter(subscriber => !recipients.includes(subscriber) && (source.dispatched.get(subscriber) ?? 0) <= seq);
      for (const subscriber of behind) source.owed.delete(subscriber);
      if (behind.length > 0) {
        const change = this.#context.change();
        for (const subscriber of behind) subscriber.push({ kind: "change", change, rows: [row], sync: [], reads: [] });
      }
    }
    this.#armSyncRetry(source);
    return row;
  }

  noteHandout(subscriber: Subscriber, row: Exclude<StreamRow, RunPanelRow>): void {
    const source = this.#syncRows.find(candidate => candidate.model === row.model);
    if (source === undefined) return;
    if (row.value.state === "unavailable") source.owed.add(subscriber);
    else source.owed.delete(subscriber);
    this.#armSyncRetry(source);
  }

  #armSyncRetry(source: SyncRowSource): void {
    if (source.owed.size === 0) {
      source.retry?.();
      source.retry = undefined;
      return;
    }
    if (source.retry !== undefined) return;
    let live = true;
    const cancel = this.#schedule(ROW_RETRY_MS, () => {
      if (!live) return;
      live = false;
      source.retry = undefined;
      this.#publishSyncRow(source);
    });
    source.retry = () => { live = false; cancel(); };
  }

  #publishSyncRow(source: SyncRowSource): void {
    const owed = [...this.#context.subscribers].filter(subscriber => subscriber.isOpen);
    for (const subscriber of source.owed) if (!owed.includes(subscriber)) source.owed.delete(subscriber);
    if (owed.length === 0) {
      this.#armSyncRetry(source);
      return;
    }
    const read = this.#syncRowOf(source, owed);
    const change = this.#context.change();
    const answered = read !== undefined && !("settled" in read) ? [read] : [];
    const pending = read !== undefined && "settled" in read ? [read] : [];
    for (const subscriber of owed) subscriber.push({ kind: "change", change, rows: answered, sync: pending, reads: [] });
  }
}
