import assert from "node:assert/strict";
import fs, { existsSync, mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { it, vi } from "vitest";
import { appendLocalDebug, appendProfileSelectionChange, importAvailableBootDiagnostics, importLocalDebugLogViaWriter, mirrorDebugEvent, ProfileSessionLogUnavailableError, readLocalDebugLog } from "../../../../src/backend/storage/events/local-debug-log.js";
import { ProfileSelectionChangeSchema } from "../../../../src/models/profiles/profile.js";
import type { DebugTimelineAppend } from "../../../../src/backend/storage/events/log-mutations.js";
import { IsoInstantSchema, PositiveIntSchema } from "../../../../src/rules/identity/ids.js";
import { debugTimelineFixture } from "../../../support/helpers/backend/debug-timeline-fixture.js";

const AT = new Date("2026-10-10T12:00:00.000Z");

it("mirrors status with only the static client stream routes", () => {
  const lines: string[] = [];
  for (const route of ["/events/v1/dashboard-day/run", "/events/v1?topics=dashboard-day:2026-11-25,run:PRIVATE_STREAM"]) {
    mirrorDebugEvent({ recordedAt: IsoInstantSchema.parse(AT.toISOString()), scope: { kind: "client", clientId: "fixture" },
      event: { category: "client", phase: "failed", correlationId: "fixture", route, status: 503,
        code: "PROJECTION_DEGRADED", build: "test", pid: PositiveIntSchema.parse(process.pid), pinned: false } },
    { development: true, writeStderr: line => { lines.push(line); } });
  }
  assert.equal(lines.length, 2);
  assert.match(lines[0] ?? "", /"route":"\/events\/v1\/dashboard-day\/run","status":503/u);
  assert.doesNotMatch(lines[1] ?? "", /"route"|"status"|PRIVATE_STREAM/u);
});

function fixture() {
  const { records, repository } = debugTimelineFixture();
  return { records, append: async (record: DebugTimelineAppend) => {
    const result = repository.append(record);
    if (result.state === "queued") throw new Error("fixture-receipt-unavailable");
    return result.state;
  } };
}

it("refuses to log a selection transition when the installed package version cannot be read", () => {
  const root = mkdtempSync(join(tmpdir(), "relay-profile-log-version-"));
  const packagePath = resolve(import.meta.dirname, "../../../../package.json"), read = fs.readFileSync;
  const unavailable = new Error("synthetic package version read unavailable");
  const spy = vi.spyOn(fs, "readFileSync").mockImplementation((path, options) => {
    if (path === packagePath) throw unavailable;
    return read(path, options);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => appendProfileSelectionChange({ stateRoot: root, now: AT, phase: "started",
      reason: "profile-activated", oldGeneration: 0, newGeneration: 1 }),
    error => error instanceof ProfileSessionLogUnavailableError && error.cause === unavailable);
    assert.equal(existsSync(join(root, "logs", "boot.jsonl")), false);
  } finally { spy.mockRestore(); syncBuiltinESMExports(); rmSync(root, { recursive: true, force: true }); }
});

it("keeps closed, value-free profile transition evidence when the local spool transfers into SQLite", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-profile-log-"));
  try {
    const change = { reason: "profile-logout-requested" as const, oldGeneration: 8, newGeneration: 9 };
    for (const phase of ["started", "settled"] as const) appendProfileSelectionChange({ stateRoot: root, now: AT, phase, ...change });
    const local = readLocalDebugLog(root); assert.equal(local.state, "present");
    if (local.state !== "present") throw new Error("profile transition evidence required");
    assert.equal(local.records.length, 2);
    for (const record of local.records) {
      assert.equal(record.payload.kind, "debug"); if (record.payload.kind !== "debug") throw new Error("debug evidence required");
      assert.equal(record.payload.event.code, "PROFILE_SELECTION_CHANGED");
      assert.ok(record.payload.event.message);
      const parsed = ProfileSelectionChangeSchema.parse(JSON.parse(record.payload.event.message));
      assert.deepEqual(parsed, { ...change, caller: "src/backend/profiles/session-logout.ts:beginErasure" });
      assert.equal(ProfileSelectionChangeSchema.safeParse({ ...parsed, profileId: "private-value" }).success, false);
      assert.equal(ProfileSelectionChangeSchema.safeParse({ ...parsed, reason: "unknown" }).success, false);
      assert.equal(ProfileSelectionChangeSchema.safeParse({ ...parsed, caller: "src/backend/profiles/profile-session.ts:activate" }).success, false);
      assert.equal(ProfileSelectionChangeSchema.safeParse({ ...parsed, caller: "src/backend/profiles/session-sign-up.ts:activate" }).success, false);
    }
    const { records, append } = fixture();
    await assert.rejects(importLocalDebugLogViaWriter(root, () => Promise.reject(new Error("log-writer-unavailable"))), /log-writer-unavailable/u);
    assert.equal(existsSync(join(root, "logs/boot.jsonl")), true);
    assert.equal(await importLocalDebugLogViaWriter(root, append), 2);
    assert.equal(records.length, 2);
    assert.equal(existsSync(join(root, "logs/boot.jsonl")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("keeps a fault appended during boot import available for the next import", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-boot-handoff-"));
  const appendFault = (area: string) => appendLocalDebug({ stateRoot: root, build: "test", now: AT,
    event: { category: "boot", phase: "failed", area, pinned: false } });
  try {
    appendFault("original");
    const { records, append } = fixture();
    assert.equal(await importLocalDebugLogViaWriter(root, async record => {
      appendFault("concurrent");
      return append(record);
    }), 1);
    assert.equal(records.length, 1);

    const pending = readLocalDebugLog(root);
    assert.equal(pending.state, "present");
    assert.ok(pending.records.some(record => record.payload.event.area === "concurrent"));
    await importLocalDebugLogViaWriter(root, append);
    assert.deepEqual(records.map(record => record.payload.kind === "debug" && record.payload.event.area), ["original", "concurrent"]);
    assert.equal(readLocalDebugLog(root).state, "absent");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("replays original event identities after the boot writer commits only part of an import", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-boot-replay-"));
  try {
    for (const area of ["first", "second"]) appendLocalDebug({ stateRoot: root, build: "test", now: AT,
      event: { category: "boot", phase: "failed", area, pinned: false } });
    const initial = readLocalDebugLog(root);
    assert.equal(initial.state, "present");
    const { records, append } = fixture();
    const interruption = new Error("writer interrupted");
    await assert.rejects(importLocalDebugLogViaWriter(root, async record => {
      if (record.eventId === initial.records[1]?.eventId) throw interruption;
      return append(record);
    }), error => error === interruption);
    assert.deepEqual(readLocalDebugLog(root), initial);
    assert.deepEqual(records.map(record => record.eventId), initial.records.slice(0, 1).map(record => record.eventId));
    assert.equal(await importLocalDebugLogViaWriter(root, append), 2);
    assert.deepEqual(records.map(record => record.eventId), initial.records.map(record => record.eventId));
    assert.equal(readLocalDebugLog(root).state, "absent");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("reopens the active spool when its already opened append target is retired", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-boot-retire-"));
  const path = join(root, "logs", "boot.jsonl");
  const appendFault = (area: string) => appendLocalDebug({ stateRoot: root, build: "test", now: AT,
    event: { category: "boot", phase: "failed", area, pinned: false } });
  const { records, append } = fixture();
  appendFault("original");
  const open = fs.openSync;
  const spy = vi.spyOn(fs, "openSync").mockImplementation((name, flags, mode) => {
    const fd = open(name, flags, mode);
    if (name === path && typeof flags === "number" && (flags & fs.constants.O_APPEND) !== 0) {
      spy.mockRestore();
      syncBuiltinESMExports();
      try { fs.renameSync(path, `${path}.1`); }
      catch (error) { fs.closeSync(fd); throw error; }
    }
    return fd;
  });
  syncBuiltinESMExports();
  try {
    appendFault("concurrent");
    assert.equal(await importLocalDebugLogViaWriter(root, append), 2);
    assert.deepEqual(records.map(record => record.payload.kind === "debug" && record.payload.event.area), ["original", "concurrent"]);
  } finally { spy.mockRestore(); syncBuiltinESMExports(); rmSync(root, { recursive: true, force: true }); }
});

it.skipIf(process.platform === "win32").each([
  ["logs", "capture"], ["logs/boot.jsonl", "capture"], ["logs", "cleanup"], ["logs/boot.jsonl", "cleanup"],
] as const)("refuses a group-writable %s during boot log %s", async (member, phase) => {
  const root = mkdtempSync(join(tmpdir(), "relay-boot-custody-"));
  try {
    appendLocalDebug({ stateRoot: root, build: "test", now: AT, event: { category: "boot", phase: "failed", pinned: false } });
    const path = join(root, "logs/boot.jsonl"), before = fs.readFileSync(path);
    const loosen = () => fs.chmodSync(join(root, member), member === "logs" ? 0o770 : 0o660);
    if (phase === "capture") loosen();
    const { records, append } = fixture();
    await assert.rejects(importLocalDebugLogViaWriter(root, record => {
      if (phase === "cleanup") loosen();
      return append(record);
    }), /boot-log-path-unsafe/u);
    assert.equal(records.length, phase === "capture" ? 0 : 1);
    assert.deepEqual(fs.readFileSync(path), before);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it.each(["rejected", "thrown"] as const)("surfaces a writer failure alongside a %s boot refusal", async mode => {
  const root = mkdtempSync(join(tmpdir(), "relay-boot-refusals-"));
  try {
    for (const area of ["first", "second"]) appendLocalDebug({ stateRoot: root, build: "test", now: AT,
      event: { category: "boot", phase: "failed", area, pinned: false } });
    const before = readLocalDebugLog(root);
    const failure = new Error("log-writer-unavailable");
    const writer = Promise.withResolvers<never>();
    const imported = importAvailableBootDiagnostics(root, record => {
      if (record.payload.event.area === "first") return writer.promise;
      const refusal = new Error("timeline-event-identity-conflict");
      if (mode === "thrown") throw refusal;
      return Promise.reject(refusal);
    });
    const failedWrite = assert.rejects(writer.promise, error => error === failure);
    writer.reject(failure);
    await failedWrite;
    await assert.rejects(imported, error => error === failure);
    assert.deepEqual(readLocalDebugLog(root), before);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it.runIf(process.platform === "win32")("allows ordinary reads while the Windows boot spool append lock is held", () => {
  const root = mkdtempSync(join(tmpdir(), "relay-boot-lock-"));
  const sync = fs.fsyncSync;
  let observed = false;
  const spy = vi.spyOn(fs, "fsyncSync").mockImplementation(fd => {
    sync(fd);
    assert.equal(readLocalDebugLog(root).state, "present");
    observed = true;
  });
  syncBuiltinESMExports();
  try {
    appendLocalDebug({ stateRoot: root, build: "test", now: AT, event: { category: "boot", phase: "failed", pinned: false } });
    assert.ok(observed);
  } finally { spy.mockRestore(); syncBuiltinESMExports(); rmSync(root, { recursive: true, force: true }); }
});
