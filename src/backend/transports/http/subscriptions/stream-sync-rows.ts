import { StreamRowSchema, type StreamRow } from "../../../../models/dashboard/subscription.js";
import type { NotificationWire } from "../../../../models/dashboard/notification-wire.js";
import type { EditableSettingsWire } from "../../../../models/dashboard/settings-editor.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../rules/identity/ids.js";
import type { NotificationObservationStatus } from "../../../runs/notifications/observation.js";
import type { RowsOf, RunPanelRow, StreamOutbox as Subscriber, SyncRead, SyncRowModel } from "./stream-outbox.js";
import { readFailed, ROW_READ_DEADLINE_MS, ROW_RETRY_MS, type StreamRowContext } from "./stream-run-panel.js";

export interface StreamSyncRowSources {
  /** The observer status rides the handoff and a change when it moves. */
  readonly notificationStatus?: {
    readonly read: () => NotificationObservationStatus | Promise<NotificationObservationStatus>;
    readonly onChange: (listener: () => void) => () => void;
  };
  readonly notificationList?: {
    readonly read: () => NotificationWire[] | Promise<NotificationWire[]>;
    readonly onChange: (listener: () => void) => () => void;
    readonly notePublication?: (row: NotificationWire) => void;
  };
  /** The document `GET /settings/editable` serves; its row rides the handoff and a change after each ordinary settings commit.
   * A source may answer later, from a lane: its row then waits in the outbox like a run panel, under the same deadline. */
  readonly settings?: {
    readonly read: () => EditableSettingsWire | Promise<EditableSettingsWire>;
    readonly onChange: (listener: () => void) => () => void;
  };
}

/** A row read by the query its route serves, now or later. Each connection whose last value of it was unavailable is owed the next good one. */
interface SyncRowSource {
  readonly model: SyncRowModel;
  /** The available row, or a promise of it; a throw or rejection is sent as unavailable. */
  readonly read: () => unknown;
  readonly unavailable: () => StreamRow;
  /** The connections last handed this row as unavailable. */
  readonly owed: Set<Subscriber>;
  /** Each connection's newest read of the row, by dispatch: a good value from an older read is not sent after it. */
  readonly dispatched: Map<Subscriber, number>;
  reads: number;
  /** Cancels the pending re-read, armed while any connection is owed a good value. */
  retry: (() => void) | undefined;
  dispose: (() => void) | undefined;
}

// The timer guard traces injected timer fallbacks within each source file.
function defaultSchedule(delayMs: number, task: () => void): () => void {
  const timer = setTimeout(task, delayMs);
  timer.unref();
  return () => clearTimeout(timer);
}

/** A source's value as its row, now or once it answers. */
function rowOf<Value>(value: Value | Promise<Value>, row: (value: Value) => StreamRow): StreamRow | Promise<StreamRow> {
  return value instanceof Promise ? value.then(row) : row(value);
}

export class StreamSyncRows {
  readonly #context: StreamRowContext;
  readonly #schedule: NonNullable<StreamRowContext["schedule"]>;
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
    if (list !== undefined) this.#addSyncRow("notification-list", list.onChange,
      () => rowOf(list.read(), value => ({ model: "notification-list", key: LOCAL_OPERATOR_ACTOR_ID, value: { state: "available", value } })),
      () => ({ model: "notification-list", key: LOCAL_OPERATOR_ACTOR_ID, value: { state: "unavailable", error: readFailed() } }));
    const settings = sources.settings;
    if (settings !== undefined) this.#addSyncRow("settings", settings.onChange,
      () => rowOf(settings.read(), value => ({ model: "settings", key: "editable", value: { state: "available", value } })),
      () => ({ model: "settings", key: "editable", value: { state: "unavailable", error: readFailed() } }));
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

  /** Every sync row for these connections: the rows read now, and the reads still answering. */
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

  /** The row as its route would answer it now, for these connections, or the read that answers it later; a read that throws,
   * rejects or outlives its deadline is sent unavailable. */
  #syncRowOf(source: SyncRowSource, recipients: readonly Subscriber[]): StreamRow | SyncRead | undefined {
    if (recipients.length === 0) return undefined;
    const seq = ++source.reads;
    for (const recipient of recipients) source.dispatched.set(recipient, seq);
    let value: unknown;
    try {
      value = source.read();
    } catch {
      return this.#admitSyncRow(source, recipients, source.unavailable(), seq);
    }
    if (!(value instanceof Promise)) return this.#admitSyncRow(source, recipients, this.#syncRowValue(source, value), seq);
    const read: SyncRead = { model: source.model, owners: new Set(recipients), settled: false };
    const startedAt = this.#context.clock.monotonicMs();
    const settle = (row: StreamRow): void => {
      if (read.settled) return;
      read.settled = true;
      cancelDeadline();
      const owners = [...read.owners].filter(owner => owner.isOpen && this.#context.subscribers.has(owner));
      read.row = this.#admitSyncRow(source, owners, row, seq);
      for (const owner of read.owners) owner.deliver();
    };
    const cancelDeadline = this.#schedule(ROW_READ_DEADLINE_MS, () => { settle(source.unavailable()); });
    value.then(
      (answered: unknown) => { settle(this.#context.clock.monotonicMs() - startedAt >= ROW_READ_DEADLINE_MS ? source.unavailable() : this.#syncRowValue(source, answered)); },
      () => { settle(source.unavailable()); },
    );
    return read;
  }

  #syncRowValue(source: SyncRowSource, value: unknown): StreamRow {
    const parsed = StreamRowSchema.safeParse(value);
    return parsed.success && parsed.data.model === source.model ? parsed.data : source.unavailable();
  }

  /**
   * A good value is also sent, as a rows-only change, to every other open connection last handed the row as unavailable whose
   * own newest read was dispatched no later than this one. Who is owed is recorded at handout, in the order rows are handed.
   */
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

  /** Keeps one re-read pending while any connection is owed a good value, and none otherwise. */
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

  /** A rows-only change carrying the row, at its own cursor, to every open connection. Never retained. */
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
