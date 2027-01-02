import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, openSync, closeSync, readSync, fsyncSync, constants } from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { z } from "zod";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { localDatePart } from "../../../rules/time/clock.js";
import { DebugEventSchema, debugEventLevel, TimelineAppendSchema, TimelineDiagnosticBudgetError, type DebugEvent, type TimelineAppend } from "../../../models/events/timeline.js";
import { PROFILE_SELECTION_CHANGE_CALLERS, ProfileSelectionChangeSchema, type ProfileSelectionChangeReason } from "../../../models/profiles/profile.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { developmentDebugMirrorEnabled } from "../../../models/config/secrets.js";
import { diagnosticRequestRoute } from "../../../models/events/debug-report.js";
import { descriptorStatus, fileChanged, fileModified, fileStatus, privateFileNumber } from "../file-identity.js";
import { fsyncPath, privatePathRejects, replacePrivateFile } from "../private-path.js";
import { NATIVE_BRIDGE_VERSION } from "../../app/host/native-koffi.js";
import { lockWindowsFileDescriptor } from "../windows-private-path.js";
import { DebugTimelineAppendSchema, LogAppendRefusalSchema, type DebugTimelineAppend } from "./log-mutations.js";

const MAX_BYTES = 5 * 1024 * 1024;
const BOOT_LOG = "boot.jsonl";
type FileStatus = ReturnType<typeof descriptorStatus>;
const sameFile = (left: FileStatus, right: FileStatus | undefined): boolean => right !== undefined && left.dev === right.dev && left.ino === right.ino;

function loadFlock(): (fd: number) => boolean {
  const native: unknown = createRequire(import.meta.url)("koffi");
  if (typeof native !== "object" || native === null || !("version" in native) || native.version !== NATIVE_BRIDGE_VERSION
    || !("load" in native) || typeof native.load !== "function") throw new Error("boot-log-native-lock-unavailable");
  const library: unknown = Reflect.apply(native.load, native, [null]);
  if (typeof library !== "object" || library === null || !("func" in library) || typeof library.func !== "function") throw new Error("boot-log-native-lock-unavailable");
  const flock: unknown = Reflect.apply(library.func, library, ["int flock(int fd, int operation)"]);
  if (typeof flock !== "function") throw new Error("boot-log-native-lock-unavailable");
  const LOCK_EX = 2;
  return fd => Reflect.apply(flock, undefined, [fd, LOCK_EX]) === 0;
}

let flock: ReturnType<typeof loadFlock> | undefined;
function withLockedBootLog<T>(path: string, flags: number, use: (fd: number, file: FileStatus) => T): T | "not-current" {
  let fd: number;
  try { fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "not-current";
    throw error;
  }
  let unlock: (() => void) | undefined;
  try {
    if (process.platform === "win32") unlock = lockWindowsFileDescriptor(fd, MAX_BYTES + 1);
    else if (!(flock ??= loadFlock())(fd)) throw new Error("boot-log-file-lock-failed");
    const file = descriptorStatus(fd), named = fileStatus(path, true);
    if (named !== undefined && !named.isFile()) throw new Error("boot-log-path-unsafe");
    if (!sameFile(file, named)) return "not-current";
    return use(fd, file);
  } finally {
    try { unlock?.(); } finally { closeSync(fd); }
  }
}

function bootLogPaths(root: string) {
  const directory = join(root, "logs"), current = join(directory, BOOT_LOG);
  for (const target of [directory, current]) {
    if (fileStatus(target, true)?.isSymbolicLink()) throw new Error("boot-log-path-unsafe");
  }
  return { directory, current };
}

function bootLogSegments(directory: string): string[] {
  if (fileStatus(directory, true) === undefined) return [];
  return readdirSync(directory)
    .filter(name => /^boot\.jsonl\.[1-9]\d*$/u.test(name))
    .sort((left, right) => left.length - right.length || left.localeCompare(right));
}

export function mirrorDebugEvent(record: Pick<TimelineAppend, "recordedAt" | "scope" | "workflow"> & { event: DebugEvent },
  options: { development?: boolean; writeStderr?: (line: string) => void } = {}): void {
  if (process.versions.electron !== undefined || process.argv.includes("--prod")
    || !(options.development ?? (developmentDebugMirrorEnabled() || process.execArgv.includes("--conditions=development")))) return;
  const { category, phase, code, area, reason, correlationId, chatGptInference, durationMs } = DebugEventSchema.parse(record.event);
  const http = category === "http" ? { method: record.event.method, route: record.event.route, status: record.event.status }
    : category === "client" && record.event.route !== undefined && diagnosticRequestRoute(record.event.route) === record.event.route
      ? { route: record.event.route, status: record.event.status } : {};
  (options.writeStderr ?? (line => { process.stderr.write(line); }))(JSON.stringify({ time: record.recordedAt,
    level: debugEventLevel(record.event), category, phase, code, area, reason, correlationId, chatGptInference, ...http,
    durationMs: code === "authority-transaction" && reason === "slow-operation" ? durationMs : undefined,
    scope: record.scope, workflow: record.workflow }) + "\n");
}

export function appendLocalDebug(input: { stateRoot: string; build: string; now: Date; correlationId?: string;
  event: Omit<DebugEvent, "build" | "pid" | "correlationId"> }) {
  const { directory, current: path } = bootLogPaths(input.stateRoot);
  const eventId = randomUUID();
  const correlationId = input.correlationId === undefined ? eventId : z.uuid().parse(input.correlationId);
  const event = DebugEventSchema.parse({ ...input.event, correlationId, build: input.build, pid: process.pid });
  const record = TimelineAppendSchema.parse({ schemaVersion: 1, eventId,
    scope: { kind: "transport", connectionId: event.category === "session" ? "profile-registry" : "database-unavailable" },
    occurredAt: input.now.toISOString(), recordedAt: input.now.toISOString(), retentionDate: localDatePart(input.now),
    payload: { kind: "debug", event }, source: { kind: "native" } });
  const line = `${canonicalJsonStringify(record)}\n`;
  const lineBytes = Buffer.byteLength(line);
  if (lineBytes > MAX_BYTES) throw new Error("boot-log-cap-exceeded");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const logs = fileStatus(directory);
  if (!logs.isDirectory() || privatePathRejects(directory, logs, "private")) throw new Error("boot-log-path-unsafe");
  const write = process.platform === "win32" ? constants.O_RDWR : constants.O_WRONLY;
  let rotated = false;
  for (;;) {
    if (!sameFile(logs, fileStatus(directory))) throw new Error("boot-log-path-unsafe");
    const current = fileStatus(path, true);
    if (current !== undefined && !current.isFile()) throw new Error("boot-log-path-unsafe");
    const appended = withLockedBootLog(path, write | constants.O_APPEND | constants.O_CREAT, (fd, file) => {
      if (!sameFile(logs, fileStatus(directory))) throw new Error("boot-log-path-unsafe");
      assertBootLogFile(path, file, true);
      if (privateFileNumber(file.size) + lineBytes > MAX_BYTES) {
        if (event.category !== "session" || file.size > MAX_BYTES) throw new Error("boot-log-cap-exceeded");
        const last = bootLogSegments(directory).at(-1);
        const generation = BigInt(last?.slice(BOOT_LOG.length + 1) ?? "0") + 1n;
        const archive = `${path}.${generation}`;
        if (fileStatus(archive, true) !== undefined) throw new Error("boot-log-path-unsafe");
        replacePrivateFile(path, archive);
        fsyncPath(directory);
        rotated = true;
        return false;
      }
      appendFileSync(fd, line);
      fsyncSync(fd);
      if (rotated) fsyncPath(directory);
      return true;
    });
    if (appended === true) break;
  }
  mirrorDebugEvent({ ...record, event });
}

export class ProfileSessionLogUnavailableError extends Error {
  readonly code = "PROFILE_SESSION_LOG_UNAVAILABLE";
  constructor(cause: unknown) { super(ERROR_CATALOG.PROFILE_SESSION_LOG_UNAVAILABLE.text, { cause }); this.name = "ProfileSessionLogUnavailableError"; }
}

export function appendProfileSelectionChange(input: { stateRoot: string; now: Date; phase: "started" | "settled";
  reason: ProfileSelectionChangeReason; oldGeneration: number; newGeneration: number }): void {
  try {
    const change = ProfileSelectionChangeSchema.parse({ reason: input.reason, caller: PROFILE_SELECTION_CHANGE_CALLERS[input.reason],
      oldGeneration: input.oldGeneration, newGeneration: input.newGeneration });
    const build = z.object({ version: z.string().min(1) }).parse(JSON.parse(readFileSync(resolve(import.meta.dirname, "../../../../package.json"), "utf8"))).version;
    appendLocalDebug({ stateRoot: input.stateRoot, now: input.now, build,
      event: { category: "session", phase: input.phase, code: "PROFILE_SELECTION_CHANGED", area: "profile-selection",
        reason: change.reason, message: canonicalJsonStringify(change), pinned: true } });
  } catch (cause) { throw new ProfileSessionLogUnavailableError(cause); }
}

function parseLocalDebugLog(content: string) {
  if (!content.endsWith("\n")) throw new Error("boot-log-incomplete");
  const lines = content.trimEnd().split("\n");
  return lines.map(line => {
    let input: unknown;
    try { input = JSON.parse(line); } catch { throw new Error("boot-log-invalid"); }
    const parsed = DebugTimelineAppendSchema.safeParse(input);
    if (!parsed.success || parsed.data.scope.kind !== "transport") throw new Error("boot-log-invalid");
    const event = parsed.data.payload.event;
    if (event.category === "session" && event.code === "PROFILE_SELECTION_CHANGED" && parsed.data.scope.connectionId === "profile-registry") {
      if (event.message === undefined) throw new Error("boot-log-invalid");
      const change = ProfileSelectionChangeSchema.parse(JSON.parse(event.message));
      if (event.reason !== change.reason || event.area !== "profile-selection" || event.phase !== "started" && event.phase !== "settled") throw new Error("boot-log-invalid");
    } else if (event.category !== "boot" || parsed.data.scope.connectionId !== "database-unavailable") throw new Error("boot-log-invalid");
    return parsed.data;
  });
}

const fileIdentity = (stats: FileStatus) => [stats.dev, stats.ino, stats.size, fileModified(stats), fileChanged(stats)].join(":");

function assertBootLogFile(path: string, file: FileStatus, requirePrivate: boolean): void {
  if (!file.isFile() || privateFileNumber(file.nlink) !== 1 || requirePrivate && privatePathRejects(path, file, "private")) throw new Error("boot-log-path-unsafe");
}

function readBootLogContent(fd: number, before: FileStatus): string {
  if (before.size > MAX_BYTES) throw new Error("boot-log-cap-exceeded");
  const size = privateFileNumber(before.size), bytes = Buffer.alloc(size + 1);
  let count = 0;
  while (count < bytes.length) {
    const read = readSync(fd, bytes, count, bytes.length - count, count);
    if (read === 0) break;
    count += read;
  }
  if (count !== size || fileIdentity(before) !== fileIdentity(descriptorStatus(fd))) throw new Error("boot-log-concurrent-write");
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, count)); }
  catch { throw new Error("boot-log-invalid"); }
}

function readLocalDebugFile(path: string) {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = descriptorStatus(descriptor);
    assertBootLogFile(path, before, true);
    const records = parseLocalDebugLog(readBootLogContent(descriptor, before));
    if (fileIdentity(before) !== fileIdentity(fileStatus(path))) throw new Error("boot-log-concurrent-write");
    return records;
  } finally { closeSync(descriptor); }
}

export function readLocalDebugLog(stateRoot: string) {
  const { current, directory } = bootLogPaths(stateRoot);
  const before = fileStatus(directory, true);
  const files = bootLogSegments(directory).map(name => join(directory, name));
  if (existsSync(current)) files.push(current);
  if (files.length === 0) return { state: "absent" as const, reason: "boot-log-missing" as const };
  if (before === undefined || !before.isDirectory() || privatePathRejects(directory, before, "private")) throw new Error("boot-log-path-unsafe");
  const records = files.flatMap(readLocalDebugFile);
  if (fileIdentity(before) !== fileIdentity(fileStatus(directory))) throw new Error("boot-log-concurrent-write");
  return { state: "present" as const, records };
}

function captureLocalDebugLog(stateRoot: string) {
  const { current, directory } = bootLogPaths(stateRoot);
  const parent = fileStatus(directory, true);
  const assertParent = (requirePrivate: boolean) => {
    const named = fileStatus(directory);
    if (parent === undefined || !sameFile(parent, named) || !named.isDirectory()
      || requirePrivate && privatePathRejects(directory, named, "private")) throw new Error("boot-log-path-unsafe");
  };
  const files = [...bootLogSegments(directory).map(name => join(directory, name)), current].flatMap(path => {
    const captured = withLockedBootLog(path, constants.O_RDONLY, (fd, file) => {
      assertParent(false);
      assertBootLogFile(path, file, path !== current);
      if (path === current && privateFileNumber(file.size) === 0) return undefined;
      return { path, file, content: readBootLogContent(fd, file), identity: fileIdentity(file) };
    });
    return captured === undefined || captured === "not-current" ? [] : [captured];
  });
  const records = files.flatMap(file => parseLocalDebugLog(file.content));
  if (files.length > 0) assertParent(true);
  for (const captured of files) assertBootLogFile(captured.path, captured.file, true);
  const remove = () => {
    for (const pending of files) {
      withLockedBootLog(pending.path, constants.O_RDONLY, (fd, file) => {
        assertParent(true);
        assertBootLogFile(pending.path, file, true);
        if (fileIdentity(file) === pending.identity && readBootLogContent(fd, file) === pending.content) unlinkSync(pending.path);
      });
    }
    return records.length;
  };
  return { records, remove };
}

export async function importLocalDebugLogViaWriter(stateRoot: string, append: (record: DebugTimelineAppend) => Promise<"inserted" | "existing">): Promise<number> {
  const { records, remove } = captureLocalDebugLog(stateRoot);
  const receipts = await Promise.allSettled(records.map(async record => append(record)));
  let refusal: PromiseRejectedResult | undefined;
  for (const receipt of receipts) {
    if (receipt.status === "rejected") {
      if (!bootDiagnosticsRetained(receipt.reason)) throw receipt.reason;
      refusal ??= receipt;
    } else if (receipt.value !== "inserted" && receipt.value !== "existing") throw new Error("boot-log-import-verification-failed");
  }
  if (refusal !== undefined) throw refusal.reason;
  return remove();
}

function bootDiagnosticsRetained(error: unknown): boolean {
  return error instanceof TimelineDiagnosticBudgetError || (error instanceof Error && LogAppendRefusalSchema.safeParse(error.message).success);
}

export async function importAvailableBootDiagnostics(stateRoot: string, append: Parameters<typeof importLocalDebugLogViaWriter>[1]): Promise<void> {
  try { await importLocalDebugLogViaWriter(stateRoot, append); }
  catch (error) { if (!bootDiagnosticsRetained(error)) throw error; }
}
