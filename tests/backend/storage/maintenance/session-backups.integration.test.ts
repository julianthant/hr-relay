import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, cpSync, existsSync, linkSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { startLogWriter } from "../../../../src/backend/storage/events/log-writer.js";
import { createSessionBackups, SESSION_BACKUP_INTERVAL_MS } from "../../../../src/backend/storage/maintenance/session-backups.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { AuthoritySourceClosureUnprovedError, hasUnprovedSourceClosure } from "../../../../src/backend/storage/source-closure.js";
import { AuthorityBackupService, parseBackupManifestFile } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { boundProfileCredentials, createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";

const closeFault = vi.hoisted(() => ({ armed: undefined as (() => void) | undefined, descriptors: new Set<number>() }));
const afterListing = vi.hoisted(() => ({ directory: undefined as string | undefined, run: undefined as (() => void) | undefined }));
vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const openSync = ((path: Parameters<typeof actual.openSync>[0], ...rest: unknown[]) => {
    const descriptor = (actual.openSync as (...args: unknown[]) => number)(path, ...rest);
    if (closeFault.armed !== undefined && String(path).endsWith(".sqlite.tmp")) closeFault.descriptors.add(descriptor);
    return descriptor;
  }) as typeof actual.openSync;
  const closeSync = ((descriptor: number) => {
    actual.closeSync(descriptor);
    const onFault = closeFault.armed;
    if (onFault === undefined || !closeFault.descriptors.delete(descriptor)) return;
    closeFault.armed = undefined;
    onFault();
    throw Object.assign(new Error("injected close failure"), { code: "EIO" });
  }) as typeof actual.closeSync;
  const readdirSync = ((path: Parameters<typeof actual.readdirSync>[0], ...rest: unknown[]) => {
    const listed = (actual.readdirSync as (...args: unknown[]) => unknown)(path, ...rest);
    const run = afterListing.run;
    if (run !== undefined && String(path) === afterListing.directory) { afterListing.run = undefined; run(); }
    return listed;
  }) as typeof actual.readdirSync;
  return { ...actual, default: { ...actual, openSync, closeSync, readdirSync }, openSync, closeSync, readdirSync };
});

const MINUTE = 60_000;
const START = "2026-11-16T09:00:00.000Z";
const NEXT_BACKUP = SESSION_BACKUP_INTERVAL_MS + 1;
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  closeFault.armed = undefined;
  afterListing.run = undefined;
  closeFault.descriptors.clear();
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function openAuthority(clock: ReturnType<typeof manualClock>) {
  const bound = await createBoundProfileFixture();
  const database = AuthorityDatabase.open(bound.admission, { path: bound.path, busyTimeoutMs: 250, migrationOwner: "session-backups" },
    { clock, credentials: boundProfileCredentials(bound.admission) });
  const writer = startLogWriter({ statePath: bound.path, root: bound.stateRoot, onFault: () => {} });
  await writer.ready;
  const close = async () => {
    await writer.close();
    database.close();
    await bound.close();
  };
  return { bound, database, close };
}

type OpenAuthority = Awaited<ReturnType<typeof openAuthority>>;

function backup(authority: OpenAuthority, directory: string, clock: ReturnType<typeof manualClock>, purpose?: "clean-shutdown" | "in-session") {
  const { bound, database } = authority;
  return new AuthorityBackupService(bound.admission, database.backup, { directory, ...(purpose === undefined ? {} : { purpose }) }, clock)
    .request({ trigger: purpose === "in-session" ? "interval" : "schema-migration", requiredGeneration: database.getMeta().authorityGeneration });
}

function startCase(authority: OpenAuthority, clock: ReturnType<typeof manualClock>, directory: string, close: () => void | Promise<void>) {
  const { bound, database } = authority;
  const sessionBackups = createSessionBackups({ admission: bound.admission, database, clock, directory });
  const events: unknown[] = [];
  sessionBackups.start({ emit: input => events.push(input) });
  cleanups.push(async () => {
    sessionBackups.requestCancellation();
    let drainFailure: { error: unknown } | undefined;
    await sessionBackups.awaitCancellation().catch((error: unknown) => { if (!hasUnprovedSourceClosure(error)) drainFailure = { error }; });
    if (existsSync(directory)) chmodSync(directory, 0o700);
    try { await close(); } catch (error) { if (!hasUnprovedSourceClosure(error)) throw error; }
    if (drainFailure !== undefined) throw drainFailure.error;
  });
  const names = (suffix: string) => readdirSync(directory).filter(name => name.endsWith(suffix)).sort();
  const damage = (fileName: string) => { const path = join(directory, fileName), bytes = readFileSync(path); bytes[bytes.length - 1] ^= 1; writeFileSync(path, bytes); };
  const otherBackup = (purpose?: "clean-shutdown") => backup(authority, directory, clock, purpose);
  return { bound, clock, directory, sessionBackups, events, otherBackup, damage, names };
}

async function seedOtherKinds(f: ReturnType<typeof startCase>) {
  const { manifests } = await f.otherBackup("clean-shutdown");
  const [shutdown] = manifests;
  expect(manifests).toHaveLength(1);
  const backupFileName = shutdown.backupFileName.replace(/[0-9a-f-]{36}\.shutdown\.sqlite$/u, `${randomUUID()}.sqlite`);
  const plain = { ...shutdown, backupFileName };
  for (const suffix of ["", ".timeline.db", ".dashboard.db"]) {
    cpSync(join(f.directory, shutdown.backupFileName + suffix), join(f.directory, backupFileName + suffix), { force: false, errorOnExist: true });
  }
  const path = join(f.directory, `${backupFileName}.manifest.json`);
  writeFileSync(path, `${canonicalJsonStringify(plain)}\n`, { mode: 0o600, flag: "wx" });
  expect(parseBackupManifestFile(path)).toEqual(plain);
}

async function fixture() {
  const clock = manualClock(new Date(START));
  const authority = await openAuthority(clock);
  const { bound, database } = authority;
  const directory = join(bound.stateRoot, "backups", "authority");
  const testCase = startCase(authority, clock, directory, authority.close);
  let occurrence = 0;
  const commitChange = () => {
    const at = clock.now().toISOString();
    database.withAuthorityTransaction(repositories => repositories.notificationHealth.put({ concern: "disk-space", active: true, occurrence: ++occurrence, samples: [], observedAt: at, createdAt: at }));
  };
  const sessionBackup = () => backup(authority, directory, clock, "in-session");
  return { ...testCase, commitChange, sessionBackup };
}

describe("hourly in-session backup", () => {
  it("retires a lone log companion from an interrupted session backup deletion", async () => {
    const f = await fixture();
    await expect(f.sessionBackups.check()).resolves.toBe("taken");
    const [kept] = f.names(".session.sqlite");
    const orphan = kept.replace(/-[0-9a-f-]{36}\.session/u, "-00000000-0000-4000-8000-000000000000.session");
    writeFileSync(join(f.directory, `${orphan}.dashboard.db`), "unpaired log", { mode: 0o600 });
    await expect(f.sessionBackups.check()).resolves.toBe("recent");
    expect(f.names(".session.sqlite.dashboard.db")).toEqual([`${kept}.dashboard.db`]);
    expect(f.names(".session.sqlite")).toEqual([kept]);
  });

  it.each(["missing", "damaged"] as const)("replaces a session backup whose log companion is %s", async damage => {
    const f = await fixture();
    await expect(f.sessionBackups.check()).resolves.toBe("taken");
    const previous = f.names(".session.sqlite")[0];
    const companion = `${previous}.timeline.db`;
    if (damage === "missing") rmSync(join(f.directory, companion));
    else f.damage(companion);
    await expect(f.sessionBackups.check()).resolves.toBe("taken");
    const [replacement] = f.names(".session.sqlite");
    expect(replacement).not.toBe(previous);
    expect(f.names(".session.sqlite.timeline.db")).toEqual([`${replacement}.timeline.db`]);
    expect(f.names(".session.sqlite.dashboard.db")).toEqual([`${replacement}.dashboard.db`]);
  });

  it("takes a backup only when the store changed and the newest backup is over an hour old", async () => {
    const f = await fixture();
    await expect(f.sessionBackups.check()).resolves.toBe("taken");
    f.clock.advanceWall(SESSION_BACKUP_INTERVAL_MS);
    f.commitChange();
    await expect(f.sessionBackups.check()).resolves.toBe("recent");
    f.clock.advanceWall(1);
    await expect(f.sessionBackups.check()).resolves.toBe("taken");
    f.clock.advanceWall(SESSION_BACKUP_INTERVAL_MS + 1);
    await expect(f.sessionBackups.check()).resolves.toBe("unchanged");
    expect(f.names(".session.sqlite.manifest.json")).toHaveLength(1);
  });

  it("keeps the previous in-session backup until the new one verified and leaves other kinds alone", async () => {
    const f = await fixture();
    await seedOtherKinds(f);
    const others = [...f.names(".shutdown.sqlite"), ...f.names(".shutdown.sqlite.manifest.json")];
    const plain = readdirSync(f.directory).filter(name => !name.includes(".shutdown")).sort();
    f.clock.advanceWall(SESSION_BACKUP_INTERVAL_MS + 1); f.commitChange();
    await expect(f.sessionBackups.check()).resolves.toBe("taken");
    const first = f.names(".session.sqlite.manifest.json");
    expect(first).toHaveLength(1);
    f.clock.advanceWall(SESSION_BACKUP_INTERVAL_MS + 1); f.commitChange();
    chmodSync(f.directory, 0o500);
    await expect(f.sessionBackups.check()).resolves.toBe("failed");
    chmodSync(f.directory, 0o700);
    expect(f.names(".session.sqlite.manifest.json")).toEqual(first);
    f.clock.advanceMonotonic(5 * MINUTE);
    await expect(f.sessionBackups.check()).resolves.toBe("taken");
    const second = f.names(".session.sqlite.manifest.json");
    expect(second).toHaveLength(1);
    expect(second).not.toEqual(first);
    expect(f.names(".session.sqlite")).toEqual(second.map(name => name.slice(0, -".manifest.json".length)));
    for (const log of ["timeline", "dashboard"]) {
      expect(f.names(`.session.sqlite.${log}.db`)).toEqual(second.map(name => name.replace(/\.manifest\.json$/u, `.${log}.db`)));
    }
    expect([...f.names(".shutdown.sqlite"), ...f.names(".shutdown.sqlite.manifest.json")]).toEqual(others);
    expect(readdirSync(f.directory).filter(name => !name.includes(".shutdown") && !name.includes(".session")).sort()).toEqual(plain);
  });

  it("reports a failed backup once and does not retry within five minutes", async () => {
    const f = await fixture();
    await expect(f.sessionBackups.check()).resolves.toBe("taken");
    const previous = f.names(".session.sqlite.manifest.json");
    f.clock.advanceWall(SESSION_BACKUP_INTERVAL_MS + 1); f.commitChange();
    chmodSync(f.directory, 0o500);
    await expect(f.sessionBackups.check()).resolves.toBe("failed");
    f.clock.advanceMonotonic(5 * MINUTE - 1);
    await expect(f.sessionBackups.check()).resolves.toBe("failed");
    chmodSync(f.directory, 0o700);
    expect(f.events).toHaveLength(1);
    expect(f.events[0]).toMatchObject({ category: "worker", phase: "failed", area: "session-backup", reason: "session-backup-failed" });
    expect(f.names(".session.sqlite.manifest.json")).toEqual(previous);
    f.clock.advanceMonotonic(1);
    await expect(f.sessionBackups.check()).resolves.toBe("taken");
  });

  it("stops without leftovers when cancelled during a backup", async () => {
    const f = await fixture();
    const running = f.sessionBackups.check();
    expect(f.sessionBackups.hasUnquiescedWork()).toBe(true);
    f.sessionBackups.requestCancellation();
    await f.sessionBackups.awaitCancellation();
    await expect(running).resolves.toBe("stopped");
    expect(f.sessionBackups.hasUnquiescedWork()).toBe(false);
    expect(readdirSync(f.directory).filter(name => name.startsWith(".") || name.includes(".session"))).toEqual([]);
    expect(f.events).toEqual([]);
    await expect(f.sessionBackups.check()).resolves.toBe("stopped");
  });

  describe("unproved source closure", () => {
    const failure = () => new AuthoritySourceClosureUnprovedError([new Error("injected descriptor close failure")]);
    it("stops for good, keeps work unquiesced and fails the drain", async () => {
      const f = await fixture();
      const request = vi.spyOn(AuthorityBackupService.prototype, "request").mockRejectedValue(failure());
      await expect(f.sessionBackups.check()).resolves.toBe("failed");
      expect(f.sessionBackups.hasUnquiescedWork()).toBe(true);
      await expect(f.sessionBackups.awaitCancellation()).rejects.toBeInstanceOf(AuthoritySourceClosureUnprovedError);
      await expect(f.sessionBackups.check()).resolves.toBe("failed");
      expect(request).toHaveBeenCalledTimes(1);
    });
    it("is not hidden by a cancellation that raced the failure", async () => {
      const f = await fixture();
      let fail!: () => void;
      const requested = new Promise<void>(resolve => {
        vi.spyOn(AuthorityBackupService.prototype, "request").mockImplementation(() => new Promise((_, reject) => { fail = () => reject(failure()); resolve(); }));
      });
      const running = f.sessionBackups.check();
      await requested;
      f.sessionBackups.requestCancellation();
      fail();
      await expect(running).resolves.toBe("failed");
      expect(f.sessionBackups.hasUnquiescedWork()).toBe(true);
      await expect(f.sessionBackups.awaitCancellation()).rejects.toBeInstanceOf(AuthoritySourceClosureUnprovedError);
    });
    it("keeps the copy it could not prove closed when a cancellation races the failure", async () => {
      const f = await fixture();
      closeFault.armed = () => f.sessionBackups.requestCancellation();
      await expect(f.sessionBackups.check()).resolves.toBe("failed");
      await expect(f.sessionBackups.awaitCancellation()).rejects.toBeInstanceOf(AuthoritySourceClosureUnprovedError);
      expect(readdirSync(f.directory).filter(name => name.endsWith(".sqlite.tmp"))).toHaveLength(1);
    });
  });

  describe("newest verified backup", () => {
    it.each(["deleted", "altered"] as const)("ignores a manifest whose backup bytes are %s", async fault => {
      const f = await fixture();
      await expect(f.sessionBackups.check()).resolves.toBe("taken");
      const file = f.names(".session.sqlite")[0];
      if (fault === "deleted") rmSync(join(f.directory, file)); else f.damage(file);
      f.clock.advanceWall(SESSION_BACKUP_INTERVAL_MS + 1);
      await expect(f.sessionBackups.check()).resolves.toBe("taken");
    });
  });

  describe("interrupted replacement", () => {
    const { value: request } = Object.getOwnPropertyDescriptors(AuthorityBackupService.prototype).request;
    assert.ok(request);
    let retainedAuthority: OpenAuthority | undefined;
    let seedDirectory: string;

    beforeAll(async () => {
      const clock = manualClock(new Date(START));
      retainedAuthority = await openAuthority(clock);
      seedDirectory = join(retainedAuthority.bound.stateRoot, "backups", "authority");
      await backup(retainedAuthority, seedDirectory, clock, "in-session");
      clock.advanceWall(NEXT_BACKUP);
      await backup(retainedAuthority, seedDirectory, clock, "in-session");
    });
    afterAll(async () => { await retainedAuthority?.close(); });

    const retainedFixture = () => {
      assert.ok(retainedAuthority);
      const clock = manualClock(new Date(Date.parse(START) + NEXT_BACKUP));
      const directory = mkdtempSync(join(retainedAuthority.bound.stateRoot, "session-backup-case-"));
      const testCase = startCase(retainedAuthority, clock, directory, () => rmSync(directory, { recursive: true }));
      cpSync(seedDirectory, directory, { recursive: true });
      return testCase;
    };

    it("keeps only the newest verified pair on the next check, even when the answer is recent", async () => {
      const f = await fixture();
      await seedOtherKinds(f);
      const others = readdirSync(f.directory).sort();
      await f.sessionBackup();
      f.clock.advanceWall(SESSION_BACKUP_INTERVAL_MS + 1);
      await f.sessionBackup();
      const newest = f.names(".session.sqlite.manifest.json").at(-1)!;
      expect(f.names(".session.sqlite")).toHaveLength(2);
      await expect(f.sessionBackups.check()).resolves.toBe("recent");
      expect(f.names(".session.sqlite.manifest.json")).toEqual([newest]);
      expect(f.names(".session.sqlite")).toEqual([newest.slice(0, -".manifest.json".length)]);
      expect(readdirSync(f.directory).filter(name => !name.includes(".session")).sort()).toEqual(others);
    });
    it("keeps the older verified pair when the newest pair's bytes are broken", async () => {
      const f = retainedFixture();
      const older = f.names(".session.sqlite.manifest.json")[0];
      const newest = f.names(".session.sqlite").find(name => `${name}.manifest.json` !== older)!;
      f.damage(newest);
      await expect(f.sessionBackups.check()).resolves.toBe("unchanged");
      expect(f.names(".session.sqlite.manifest.json")).toEqual([older]);
      expect(f.names(".session.sqlite")).toEqual([older.slice(0, -".manifest.json".length)]);
    });
    const lock = (f: ReturnType<typeof retainedFixture>, fileName: string, how: "mode" | "unsearchable folder") => {
      const path = join(f.directory, fileName);
      if (how === "mode") { chmodSync(path, 0o000); const undo = () => { if (existsSync(path)) chmodSync(path, 0o600); }; cleanups.push(undo); return undo; }
      const folder = mkdtempSync(join(f.bound.stateRoot, "locked-")), moved = join(folder, fileName);
      renameSync(path, moved); symlinkSync(moved, path); chmodSync(folder, 0o000);
      const undo = () => { if (!existsSync(folder)) return; chmodSync(folder, 0o700); if (existsSync(moved)) { rmSync(path, { force: true }); renameSync(moved, path); } rmSync(folder, { recursive: true, force: true }); };
      cleanups.push(undo); return undo;
    };
    const failedOnce = (f: ReturnType<typeof startCase>) => {
      expect(f.events).toHaveLength(1);
      expect(f.events[0]).toMatchObject({ category: "worker", phase: "failed", area: "session-backup", reason: "session-backup-failed" });
    };
    const allFiles = (f: ReturnType<typeof startCase>) => readdirSync(f.directory).sort();
    it.each([
      ["database", ".session.sqlite", "symlink"],
      ["manifest", ".session.sqlite.manifest.json", "symlink"],
      ["database", ".session.sqlite", "hard link"],
      ["manifest", ".session.sqlite.manifest.json", "hard link"],
    ] as const)("keeps both pairs when the newest %s (%s) is a %s", async (_, suffix, kind) => {
      const f = retainedFixture();
      const names = f.names(suffix);
      expect(names).toHaveLength(2);
      const path = join(f.directory, names[1]), moved = path + ".original";
      renameSync(path, moved);
      if (kind === "symlink") symlinkSync(moved, path);
      else linkSync(moved, path);
      const files = allFiles(f);
      await expect(f.sessionBackups.check()).resolves.toBe("failed");
      expect(allFiles(f)).toEqual(files);
      failedOnce(f);
    });
    it.each([["backup", "mode"], ["manifest", "mode"], ["backup", "unsearchable folder"]] as const)(
      "retires nothing and reports failed when the newest pair's %s cannot be read (%s)", async (part, how) => {
        const f = retainedFixture();
        const older = f.names(".session.sqlite.manifest.json")[0];
        const files = allFiles(f);
        const newest = f.names(".session.sqlite.manifest.json").find(name => name !== older)!;
        const undo = lock(f, part === "manifest" ? newest : newest.slice(0, -".manifest.json".length), how);
        await expect(f.sessionBackups.check()).resolves.toBe("failed");
        expect(allFiles(f)).toEqual(files);
        failedOnce(f);
        undo();
        await expect(f.sessionBackups.check()).resolves.toBe("recent");
        expect(f.names(".session.sqlite.manifest.json")).toEqual([newest]);
      });
    it("retires nothing and reports failed when an older session pair's backup cannot be read", async () => {
      const f = retainedFixture();
      const older = f.names(".session.sqlite.manifest.json")[0];
      const files = allFiles(f);
      const undo = lock(f, older.slice(0, -".manifest.json".length), "mode");
      await expect(f.sessionBackups.check()).resolves.toBe("failed");
      expect(allFiles(f)).toEqual(files);
      failedOnce(f);
      undo();
      await expect(f.sessionBackups.check()).resolves.toBe("recent");
      expect(f.names(".session.sqlite.manifest.json")).toEqual(files.filter(name => name.endsWith(".session.sqlite.manifest.json") && name !== older));
    });
    it("keeps a future-dated session pair when the wall clock was set back between two valid pairs", async () => {
      const f = retainedFixture();
      const files = allFiles(f);
      f.clock.setWall(new Date(Date.parse(START) + 30 * MINUTE));
      await expect(f.sessionBackups.check()).resolves.toBe("recent");
      expect(allFiles(f)).toEqual(files);
    });
    it("holds retirement when a classified pair changed while the new backup was taken", async () => {
      const f = await fixture();
      await expect(f.sessionBackups.check()).resolves.toBe("taken");
      const previous = f.names(".session.sqlite")[0];
      f.clock.advanceWall(SESSION_BACKUP_INTERVAL_MS + 1); f.commitChange();
      vi.spyOn(AuthorityBackupService.prototype, "request").mockImplementationOnce(function (this: AuthorityBackupService, ...args: Parameters<typeof request>) {
        utimesSync(join(f.directory, previous), new Date(), new Date(Date.now() - MINUTE));
        return request.apply(this, args);
      });
      await expect(f.sessionBackups.check()).resolves.toBe("failed");
      expect(f.names(".session.sqlite")).toHaveLength(2);
      expect(f.names(".session.sqlite")).toContain(previous);
      expect(f.names(".session.sqlite.manifest.json")).toHaveLength(2);
      failedOnce(f);
      await expect(f.sessionBackups.check()).resolves.toBe("recent");
      expect(f.names(".session.sqlite")).toHaveLength(1);
      expect(f.names(".session.sqlite")).not.toContain(previous);
    });
    it.each(["removed", "altered", "given a foreign source identity"] as const)("keeps the previous pair when the fresh backup's files are %s after the request", async fault => {
      const f = await fixture();
      await expect(f.sessionBackups.check()).resolves.toBe("taken");
      const previous = f.names(".session.sqlite")[0];
      f.clock.advanceWall(SESSION_BACKUP_INTERVAL_MS + 1); f.commitChange();
      vi.spyOn(AuthorityBackupService.prototype, "request").mockImplementationOnce(async function (this: AuthorityBackupService, ...args: Parameters<typeof request>) {
        const result = await request.apply(this, args), fresh = result.manifests.at(-1)!.backupFileName;
        const manifestPath = join(f.directory, `${fresh}.manifest.json`);
        if (fault === "removed") { rmSync(manifestPath); rmSync(join(f.directory, fresh)); }
        else if (fault === "altered") f.damage(fresh);
        else {
          const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { sourceDatabaseIdentity: string };
          manifest.sourceDatabaseIdentity = `${manifest.sourceDatabaseIdentity.startsWith("0") ? "1" : "0"}${manifest.sourceDatabaseIdentity.slice(1)}`;
          writeFileSync(manifestPath, JSON.stringify(manifest));
        }
        return result;
      });
      await expect(f.sessionBackups.check()).resolves.toBe("failed");
      expect(f.names(".session.sqlite")).toContain(previous);
      expect(f.names(".session.sqlite.manifest.json")).toContain(`${previous}.manifest.json`);
      failedOnce(f);
    });
    it("keeps a manifest-less session backup whose manifest appears during the pass", async () => {
      const f = await fixture();
      await expect(f.sessionBackups.check()).resolves.toBe("taken");
      const previous = f.names(".session.sqlite")[0];
      const orphan = previous.replace(/-[0-9a-f-]{36}\.session/u, "-00000000-0000-4000-8000-000000000000.session");
      writeFileSync(join(f.directory, orphan), readFileSync(join(f.directory, previous)), { mode: 0o600 });
      f.clock.advanceWall(SESSION_BACKUP_INTERVAL_MS + 1); f.commitChange();
      vi.spyOn(AuthorityBackupService.prototype, "request").mockImplementationOnce(function (this: AuthorityBackupService, ...args: Parameters<typeof request>) {
        writeFileSync(join(f.directory, `${orphan}.manifest.json`), "{}", { mode: 0o600 });
        return request.apply(this, args);
      });
      await expect(f.sessionBackups.check()).resolves.toBe("failed");
      expect(f.names(".session.sqlite")).toContain(orphan);
      failedOnce(f);
    });
    it("keeps a manifest-less session backup whose manifest is published right after the listing", async () => {
      const f = await fixture();
      await expect(f.sessionBackups.check()).resolves.toBe("taken");
      const previous = f.names(".session.sqlite")[0];
      const orphan = previous.replace(/-[0-9a-f-]{36}\.session/u, "-00000000-0000-4000-8000-000000000000.session");
      writeFileSync(join(f.directory, orphan), readFileSync(join(f.directory, previous)), { mode: 0o600 });
      Object.assign(afterListing, { directory: f.directory, run: () => writeFileSync(join(f.directory, `${orphan}.manifest.json`), "{}", { mode: 0o600 }) });
      await expect(f.sessionBackups.check()).resolves.toBe("recent");
      expect(f.names(".session.sqlite")).toContain(orphan);
      expect(f.names(".session.sqlite.manifest.json")).toContain(`${orphan}.manifest.json`);
    });
    it("retires no stale session pair when the replacement backup fails verification", async () => {
      const f = await fixture();
      await f.sessionBackup();
      f.clock.advanceWall(SESSION_BACKUP_INTERVAL_MS + 1);
      await f.sessionBackup();
      f.clock.advanceWall(SESSION_BACKUP_INTERVAL_MS + 1); f.commitChange();
      const files = allFiles(f);
      vi.spyOn(AuthorityBackupService.prototype, "request").mockRejectedValueOnce(Object.assign(new Error("injected verification read failure"), { code: "EIO" }));
      await expect(f.sessionBackups.check()).resolves.toBe("failed");
      expect(allFiles(f)).toEqual(files);
      await expect(f.sessionBackups.check()).resolves.toBe("failed");
      expect(allFiles(f)).toEqual(files);
      failedOnce(f);
    });
    it("retires no session pair when a newer backup of another kind cannot be read", async () => {
      const f = retainedFixture();
      f.clock.advanceWall(1);
      await f.otherBackup("clean-shutdown");
      const files = allFiles(f);
      lock(f, f.names(".shutdown.sqlite")[0], "mode");
      await expect(f.sessionBackups.check()).resolves.toBe("failed");
      expect(allFiles(f)).toEqual(files);
      failedOnce(f);
    });
    it.each(["foreign source identity", "renamed manifest"] as const)("keeps the older usable pair when the newest manifest has a %s", async fault => {
      const f = retainedFixture();
      const older = f.names(".session.sqlite.manifest.json")[0];
      const newest = f.names(".session.sqlite.manifest.json").find(name => name !== older)!, newestPath = join(f.directory, newest);
      const manifest = JSON.parse(readFileSync(newestPath, "utf8")) as { sourceDatabaseIdentity: string };
      if (fault === "foreign source identity") {
        manifest.sourceDatabaseIdentity = `${manifest.sourceDatabaseIdentity.startsWith("0") ? "1" : "0"}${manifest.sourceDatabaseIdentity.slice(1)}`;
        writeFileSync(newestPath, JSON.stringify(manifest));
      } else {
        writeFileSync(join(f.directory, newest.replace(/-[0-9a-f-]{36}\.session/u, "-00000000-0000-4000-8000-000000000000.session")), readFileSync(newestPath));
        rmSync(newestPath);
      }
      await expect(f.sessionBackups.check()).resolves.toBe("unchanged");
      expect(f.names(".session.sqlite.manifest.json")).toEqual([older]);
      expect(f.names(".session.sqlite")).toEqual([older.slice(0, -".manifest.json".length)]);
    });
  });
});
