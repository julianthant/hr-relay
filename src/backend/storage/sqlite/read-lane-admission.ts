import { constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { TimelinePageRequestSchema, type TimelineEventRecord } from "../../../models/events/timeline.js";
import { PositiveIntSchema } from "../../../rules/identity/ids.js";
import { ProfileDatabaseBindingSchema } from "../../../models/profiles/profile.js";
import { FileIdentitySchema } from "../../../models/storage/file-identity.js";
import { requireRuntimeAdmission } from "../admission/admission-identity.js";
import { RuntimeAdmission } from "../admission/admission.js";
import { fileStatus, sameDirectory } from "../file-identity.js";
import { privatePathRejects } from "../private-path.js";
import { AuthorityDatabase } from "./authority-database.js";
import { historyArchivePath, readPreviewArchive } from "./isolated-history-store.js";
import { requireDatabaseSourcePath } from "./recovery-admission.js";
import { openDashboardLogReader, openTimelineLogReader } from "./profile-local-databases.js";

export const READ_LANE_PROTOCOL = "relay.dashboard-read-lane.v1";
export const READ_LANE_OPEN_MODE = "dashboard-read-worker-read-only-no-migrate";
export const ReadLaneNameSchema = z.enum(["navigation", "search"]);
export type ReadLaneName = z.infer<typeof ReadLaneNameSchema>;

export const ReadLaneStartSchema = z.strictObject({
  protocol: z.literal(READ_LANE_PROTOCOL),
  lane: ReadLaneNameSchema,
  path: z.string().min(1),
  stateRoot: z.string().min(1),
  binding: ProfileDatabaseBindingSchema,
  identity: FileIdentitySchema,
  historyArchive: z.strictObject({ path: z.string().min(1), identity: FileIdentitySchema }).optional(),
  cursorOffset: z.number().int().nonnegative(),
  /** The navigation lane, and only it, owns the checkpoint-only connection. */
  checkpoint: z.boolean(),
});
export type ReadLaneStart = z.infer<typeof ReadLaneStartSchema>;

/** The store and its WAL companions are private single-link files; requireWal holds the worker to an open WAL source. */
export function readLaneSourceIdentity(path: string, requireWal = false): z.infer<typeof FileIdentitySchema> {
  requireDatabaseSourcePath(path);
  const source = fileStatus(path);
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const file = path + suffix, status = suffix === "" ? source : fileStatus(file, true);
    if (requireWal && status === undefined && (suffix === "-wal" || suffix === "-shm")) throw new Error("read-lane-wal-source-missing");
    if (status !== undefined && (!status.isFile() || BigInt(status.nlink) !== 1n || privatePathRejects(file, status, "group-write"))) {
      throw new Error("profile-database-identity-invalid");
    }
  }
  return { device: String(source.dev), inode: String(source.ino) };
}

/** Main thread, at lane start: the record a lane worker admits itself from. */
export function prepareReadLaneStart(admission: RuntimeAdmission, database: AuthorityDatabase, lane: ReadLaneName): ReadLaneStart {
  const owner = requireRuntimeAdmission(admission);
  owner.assertProfileRuntime();
  const path = join(owner.stateRoot, "state.db");
  owner.checks.assertReadOnlyAuthorityDatabase(path);
  const history = database.dashboardHistory();
  const cursorOffset = history.timelineCursorOffset();
  const archivePath = history === database ? undefined : historyArchivePath(owner.stateRoot);
  const archive = archivePath === undefined ? undefined : fileStatus(archivePath);
  return ReadLaneStartSchema.parse({ protocol: READ_LANE_PROTOCOL, lane, path, stateRoot: owner.stateRoot, binding: owner.profileBinding,
    identity: readLaneSourceIdentity(path), cursorOffset, checkpoint: lane === "navigation",
    ...(archivePath === undefined || archive === undefined ? {} : { historyArchive: { path: archivePath,
      identity: { device: String(archive.dev), inode: String(archive.ino) } } }) });
}

type Retain = (resource: Readonly<{ close(): void }>) => void;

// A read-only SQLite connection still creates WAL companions beside its file (sqlite.org/wal.html), so the preview reads private copies.
function copyStoppedDatabases(stateRoot: string, retain: Retain): string {
  const copy = realpathSync(mkdtempSync(join(tmpdir(), "relay-preview-state-")));
  retain({ close: () => { rmSync(copy, { recursive: true, force: true }); } });
  for (const file of ["state.db", "timeline.db", "dashboard.db", join("files", "imported-history.sqlite")]) {
    for (const name of [file, `${file}-wal`]) {
      if (lstatSync(join(stateRoot, name), { throwIfNoEntry: false }) === undefined) continue;
      mkdirSync(dirname(join(copy, name)), { recursive: true, mode: 0o700 });
      copyFileSync(join(stateRoot, name), join(copy, name), constants.COPYFILE_EXCL);
    }
  }
  return copy;
}

function preparePreviewReadLane(admission: RuntimeAdmission, retain: Retain) {
  const owner = requireRuntimeAdmission(admission);
  const { profileBinding: binding } = owner;
  owner.checks.assertReadOnlyAuthorityDatabase(join(owner.stateRoot, "state.db"));
  const stateRoot = copyStoppedDatabases(owner.stateRoot, retain);
  const path = join(stateRoot, "state.db");
  const identity = readLaneSourceIdentity(path);
  const archivePath = historyArchivePath(stateRoot);
  const file = fileStatus(archivePath, true);
  const archiveIdentity = file === undefined ? undefined : { device: String(file.dev), inode: String(file.ino) };
  const archive = archiveIdentity === undefined ? undefined : readPreviewArchive(archivePath, binding);
  const start = ReadLaneStartSchema.parse({ protocol: READ_LANE_PROTOCOL, lane: "search", path, stateRoot, binding,
    identity, cursorOffset: archive?.offset ?? 0, checkpoint: false,
    ...(archiveIdentity === undefined ? {} : { historyArchive: { path: archivePath, identity: archiveIdentity } }) });
  const assertSource = () => {
    owner.assertProfileRuntime();
    if (!sameDirectory(readLaneSourceIdentity(path), identity)) throw new Error("preview-store-source-changed");
    const current = fileStatus(historyArchivePath(stateRoot), true);
    if (archiveIdentity === undefined ? current !== undefined : current === undefined
      || !sameDirectory({ device: String(current.dev), inode: String(current.ino) }, archiveIdentity)) {
      throw new Error("read-lane-history-source-changed");
    }
  };
  assertSource();
  const lane = { start, assertSource, admission: RuntimeAdmission.forReadLane({ stateRoot, path, binding, assertSource, checkpoint: false }),
    withProvedSource<T>(read: () => T): T {
      assertSource();
      const result = read();
      assertSource();
      return result;
    } };
  return { lane, archiveEvents: archive?.events ?? [] };
}

/** Worker thread: validates the start record, re-checks its source and issues this isolate's read-lane admission. */
export function admitReadLane(input: unknown): Readonly<{ start: ReadLaneStart; admission: RuntimeAdmission; assertSource: () => void;
  withProvedSource: <T>(read: () => T) => T }> {
  if (!z.object({ protocol: z.literal(READ_LANE_PROTOCOL) }).safeParse(input).success) throw new Error("read-lane-protocol-mismatch");
  const start = ReadLaneStartSchema.parse(input);
  if (start.historyArchive === undefined && start.cursorOffset !== 0) throw new Error("read-lane-history-cursor-mismatch");
  if (start.checkpoint !== (start.lane === "navigation")) throw new Error("read-lane-checkpoint-refused");
  const assertSource = () => {
    if (!sameDirectory(readLaneSourceIdentity(start.path, true), start.identity)) throw new Error("profile-database-open-source-changed");
  };
  assertSource();
  let proving = false;
  const admission = RuntimeAdmission.forReadLane({ stateRoot: start.stateRoot, path: start.path, binding: start.binding,
    assertSource: () => { if (!proving) assertSource(); }, checkpoint: start.checkpoint });
  /**
   * One read snapshot, with the source proved when it begins and again before its result is returned, instead of on every
   * statement: a store replaced during the read still refuses that read's result.
   */
  const withProvedSource = <T>(read: () => T): T => {
    if (proving) throw new Error("read-lane-source-proof-nested");
    assertSource();
    proving = true;
    let result: T;
    try { result = read(); } finally { proving = false; }
    assertSource();
    return result;
  };
  return Object.freeze({ start, admission, assertSource, withProvedSource });
}

/**
 * Opens the lane's native read-only connection and, when the host admitted one, the history reader over both histories.
 * The stored binding must equal the start record's, and the source must still be the admitted file after the open.
 */
export function openReadLane(lane: ReturnType<typeof admitReadLane>, busyTimeoutMs: number): Readonly<{ native: AuthorityDatabase; history: AuthorityDatabase }> {
  const { start, admission, assertSource } = lane;
  const native = AuthorityDatabase.openReadLaneNative(admission, start.path, busyTimeoutMs, start.historyArchive !== undefined);
  try {
    assertSource();
    const history = native.readLaneHistory(start.historyArchive === undefined ? undefined : { ...start.historyArchive, cursorOffset: start.cursorOffset });
    assertSource();
    return Object.freeze({ native, history });
  } catch (error) { native.close(); throw error; }
}

export function readLaneLogSources(start: ReadLaneStart, timeout: number,
  retain: (resource: Readonly<{ close(): void; inTransaction(): boolean }>) => void) {
  let timeline: ReturnType<typeof openTimelineLogReader> | undefined;
  let dashboard: ReturnType<typeof openDashboardLogReader> | undefined;
  return {
    timeline() {
      if (timeline === undefined) {
        timeline = openTimelineLogReader(start.stateRoot, start.binding, timeout);
        retain(timeline);
      }
      return timeline;
    },
    dashboard() {
      if (dashboard === undefined) {
        dashboard = openDashboardLogReader(start.stateRoot, start.binding, timeout);
        retain(dashboard);
      }
      return dashboard;
    },
  };
}

type Timeline = ReturnType<typeof openTimelineLogReader>;
type TimelinePage = ReturnType<typeof TimelinePageRequestSchema.parse>;
type StepNote = Extract<TimelineEventRecord["payload"], { kind: "note" }>["note"];

const moveCursor = (row: TimelineEventRecord, offset: number): TimelineEventRecord =>
  ({ ...row, cursor: PositiveIntSchema.parse(row.cursor + offset) });

function archivePage(events: readonly TimelineEventRecord[], request: TimelinePage): TimelineEventRecord[] {
  const rows: TimelineEventRecord[] = [];
  for (const row of events) {
    if (row.cursor <= request.after) continue;
    if (request.through !== undefined && row.cursor > request.through) break;
    if (request.runId !== undefined && (row.scope.kind !== "run" || row.scope.runId !== request.runId)) continue;
    if (request.workflow !== undefined && row.workflow !== request.workflow) continue;
    const spanType = row.payload.kind === "span" ? row.payload.event.t : undefined;
    if (request.spanTypes !== undefined && !request.spanTypes.some(type => type === spanType)) continue;
    rows.push(row);
    if (rows.length === request.limit) break;
  }
  return rows;
}

function readNativePage(native: Timeline, request: TimelinePage, offset: number,
  owns: (record: TimelineEventRecord) => boolean): TimelineEventRecord[] {
  const rows: TimelineEventRecord[] = [];
  const through = request.through === undefined ? undefined : request.through - offset;
  if (through !== undefined && through <= 0) return rows;
  let after = Math.max(0, request.after - offset);
  while (rows.length < request.limit) {
    const page = native.page({ ...request, after, through, limit: request.limit - rows.length });
    const last = page.at(-1);
    if (last === undefined) break;
    after = last.cursor;
    rows.push(...page.filter(owns).map(row => moveCursor(row, offset)));
  }
  return rows;
}

/** Archive rows precede the native log. Mirror rows for archived runs belong to the archive view. */
function mergePreviewTimeline(native: Timeline, events: readonly TimelineEventRecord[]): Timeline {
  if (events.length === 0) return native;
  const offset = events.at(-1)?.cursor ?? 0;
  const archived = new Set<string>(events.flatMap(row => row.scope.kind === "run" ? [row.scope.runId] : []));
  const owns = (row: TimelineEventRecord) => row.scope.kind !== "run" || !archived.has(row.scope.runId);
  const archiveNotes = (runId?: string, matches: (note: StepNote) => boolean = () => true) => events.filter(row =>
    row.payload.kind === "note" && row.payload.note.level === "step" && matches(row.payload.note)
    && (runId === undefined || (row.scope.kind === "run" && row.scope.runId === runId)));
  return {
    ...native,
    highWaterMark: () => native.highWaterMark() + offset,
    page(input) {
      const request = TimelinePageRequestSchema.parse(input);
      const rows = archivePage(events, request);
      if (rows.length === request.limit || (request.runId !== undefined && archived.has(request.runId))) return rows;
      return [...rows, ...readNativePage(native, { ...request, limit: request.limit - rows.length }, offset, owns)];
    },
    stepNoteKeys: runId => archived.has(runId)
      ? archiveNotes(runId).map(row => ({ id: row.eventId, cursor: row.cursor }))
      : native.stepNoteKeys(runId).map(row => ({ ...row, cursor: row.cursor + offset })),
    runTimingRows(runIds) {
      const selected = new Set(runIds);
      const timing = events.filter(({ scope, payload }) => scope.kind === "run" && selected.has(scope.runId) && payload.kind === "span"
        && (payload.event.t === "run.queued" || (payload.event.t === "span.ended" && payload.event.kind === "run")));
      return [...timing, ...native.runTimingRows(runIds.filter(runId => !archived.has(runId))).map(row => moveCursor(row, offset))];
    },
    searchStepNotes(query, runId) {
      const matches = native.searchStepNotes(query, runId).filter(owns).map(row => moveCursor(row, offset));
      const needle = query.trim().toLocaleLowerCase("en");
      return needle === "" ? [] : [...archiveNotes(runId, note => note.message.toLocaleLowerCase("en").includes(needle)), ...matches];
    },
  };
}

export function openPreviewReadLane(admission: RuntimeAdmission, retain: Retain) {
  const { lane, archiveEvents } = preparePreviewReadLane(admission, retain);
  const { native, history } = openReadLane(lane, 500);
  retain(native);
  const logSources = readLaneLogSources(lane.start, 500, retain);
  const timelineLog = mergePreviewTimeline(logSources.timeline(), archiveEvents);
  const logs = { ...logSources, timeline: () => timelineLog };
  const presentationTimeline = { ...history.authority.timelineEvents, page: timelineLog.page, highWaterMark: timelineLog.highWaterMark,
    withReadSnapshot: timelineLog.withReadSnapshot };
  return { lane, native, history, logs, presentationTimeline };
}
