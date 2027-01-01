import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, onTestFinished, vi, type Mock } from "vitest";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { completePendingShutdownBackup, finishBackup } from "../../../../src/backend/app/bootstrap/startup-maintenance.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { BrowserRootsSchema } from "../../../../src/backend/storage/browser-root-contract.js";
import { fileIdentityObservation } from "../../../../src/backend/storage/file-identity.js";
import { authoritySourceDatabaseIdentity } from "../../../../src/backend/storage/sqlite/database-identity.js";
import { StoppedRegistryV5Schema } from "../../../../src/backend/storage/stopped-login-formats.js";
import { AUTHORITY_APPLICATION_ID, CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../../src/models/config/authority-schema-versions.js";
import { LogoutOperationSchema } from "../../../../src/models/profiles/profile.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { createProfileSessionWorld } from "../../helpers/backend/profile-session-world.js";
import { stoppedLoginStore } from "../storage/stopped-login.js";

export async function pendingShutdownFixture(workspace: string) {
  mkdirSync(workspace, { recursive: true, mode: 0o700 });
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  onTestFinished(() => lifetime.close());
  const admission = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  try { expect(admission.readProfileRegistry().profiles).toEqual([]); }
  finally { admission.release(); }
  const actual = await vi.importActual<typeof import("../../../../src/backend/storage/maintenance/shutdown-markers.js")>(
    "../../../../src/backend/storage/maintenance/shutdown-markers.js");
  const markers = actual.openShutdownMarkers(workspace);
  const person = "00000000-0000-4000-8000-000000000001";
  markers.writePending({ people: [person] });
  markers.noteStop();
  const control = join(workspace, ".tracker", "control");
  const path = join(control, "shutdown-backup.pending.json");
  const registry = readFileSync(join(control, "profile-registry.json"));
  const bytes = readFileSync(path);
  const assertPending = () => {
    lifetime.assertHeld();
    expect(readFileSync(path)).toEqual(bytes);
    expect(readFileSync(join(control, "profile-registry.json"))).toEqual(registry);
    expect(readFileSync(join(control, "stop-incomplete"))).toEqual(Buffer.alloc(0));
    expect(actual.shutdownBackupPendingBeforeLock(workspace)).toBe(true);
  };
  return { lifetime, probe: () => actual.shutdownBackupPendingBeforeLock(workspace), assertPending,
    async settle() {
      assertPending();
      await finishBackup(workspace, ["storage", "finish-shutdown-backup", workspace, person], () => lifetime, completePendingShutdownBackup);
      expect(markers.readPending()).toBeUndefined();
      expect(actual.shutdownBackupPendingBeforeLock(workspace)).toBe(false);
      expect(readFileSync(join(control, "profile-registry.json"))).toEqual(registry);
      expect(readFileSync(join(control, "stop-incomplete"))).toEqual(Buffer.alloc(0));
      lifetime.assertHeld();
    },
  };
}

export function syntheticShutdownMarkerRefusal(workspace: string, cause: "abandoned-stage" | "invalid-parent"): string | undefined {
  const root = join(workspace, rebuildRuntimeIsolation.stateRoot);
  if (cause === "invalid-parent") {
    mkdirSync(dirname(root), { recursive: true });
    writeFileSync(root, "invalid parent");
    return;
  }
  const control = join(workspace, ".tracker", "control");
  mkdirSync(control, { recursive: true, mode: 0o700 });
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const retained = join(control, "shutdown-backup.pending.json.stage");
  writeFileSync(retained, "synthetic interrupted publication", { mode: 0o600 });
  return retained;
}

export async function holdSyntheticShutdown(workspace: string, pending: Mock<(workspace: string) => boolean>, pause: Mock<(ms: number) => Promise<void>>, assertWaiting: () => void) {
  const fixture = await pendingShutdownFixture(workspace);
  pending.mockImplementation(target => {
    expect(target).toBe(workspace);
    return fixture.probe();
  });
  pause.mockImplementationOnce(async ms => {
    expect(ms).toBe(1000);
    assertWaiting();
    await fixture.settle();
    await fixture.lifetime.close();
  });
}

function snapshotFiles(paths: readonly string[]) {
  return paths.map(path => existsSync(path) ? readFileSync(path) : undefined);
}

async function releaseWorkspace() {
  const world = await createProfileSessionWorld();
  const { lifetime } = world.machine;
  const workspace = world.machine.readInstallationContext()?.workspace;
  if (!(lifetime instanceof RuntimeLifetimeLock) || workspace === undefined) throw new Error("Expected a synthetic installation.");
  onTestFinished(() => rmSync(workspace, { recursive: true, force: true }));
  return { world, lifetime, workspace };
}

export async function pristineReleaseWorkspace() {
  const { world, lifetime, workspace } = await releaseWorkspace();
  world.machine.release();
  return { lifetime, workspace };
}

export async function stoppedReleaseWorkspace(format: "current" | "predecessor") {
  const { world, lifetime, workspace } = await releaseWorkspace();
  const session = world.open();
  const active = session.openInstallationPerson({ createWorkspace: true, at: systemClock.now().toISOString() });
  if (active.state !== "active") throw new Error("Expected an initialized synthetic workspace.");
  const { installationId } = world.machine.readProfileRegistry();
  await session.close();
  world.machine.release();
  const root = world.machineRoot, machine = join(root, "machine"), control = join(workspace, ".tracker", "control");
  const predecessor = format === "predecessor" ? stoppedLoginStore(root, workspace) : undefined;
  const profileId = active.profileId;
  const witness = join(machine, `stopped-store-${profileId}.json`);
  const marker = join(machine, "profile-registry-version.json");
  const browserRegistryPath = join(machine, "browser-roots.json");
  const browserRegistry = BrowserRootsSchema.parse(JSON.parse(readFileSync(browserRegistryPath, "utf8")));
  if (browserRegistry.installationId !== installationId) throw new Error("Expected browser registry bound to the synthetic installation.");
  const database = join(root, "profiles", profileId, "state.db");
  const backupDirectory = join(root, "profiles", profileId, "backups", "authority");
  const files = [marker, witness, browserRegistryPath, join(machine, "profiles.json"), join(control, "profile-registry.json"),
    join(control, `stopped-store-${profileId}.pin`), join(control, `stopped-store-${profileId}.enrolled`),
    join(machine, "profile-pepper"), join(machine, "profile-verifiers.json"), join(machine, "authority-seal-key"),
    join(control, "login-removal.json"), join(control, ".login-removal.stage"), join(control, `stopped-store-${profileId}.lock`)];
  const authorityFiles = ["", "-wal", "-shm", "-journal"].map(suffix => database + suffix);
  return { lifetime, workspace, marker, control, machine, witness, profileId, installationId, backupDirectory, database,
    browserRegistryPath, browserRegistry,
    snapshot: (extraPaths: readonly string[] = []) => snapshotFiles([...files, ...authorityFiles, ...extraPaths]),
    snapshotAuthority: () => snapshotFiles(authorityFiles),
    addUnprovedMember() {
      if (predecessor === undefined) throw new Error("Expected a predecessor registry.");
      const [member] = predecessor.prior.profiles;
      if (member === undefined) throw new Error("Missing synthetic member.");
      const other = { ...member, profileId: randomUUID(), lifecycle: "cancelling" };
      const document = { ...predecessor.prior, profiles: [member, other] };
      const continuity: unknown = JSON.parse(readFileSync(predecessor.witness, "utf8"));
      if (typeof continuity !== "object" || continuity === null) throw new Error("Missing synthetic continuity.");
      writeFileSync(predecessor.registry, JSON.stringify(document));
      writeFileSync(predecessor.witness, JSON.stringify({ ...continuity,
        digest: createHash("sha256").update(canonicalJsonStringify(document)).digest("hex") }));
    },
  };
}

export function unfinishedReleaseLogout({ machine, database, profileId }: Awaited<ReturnType<typeof stoppedReleaseWorkspace>>) {
  const { sessionGeneration } = StoppedRegistryV5Schema.parse(JSON.parse(readFileSync(join(machine, "profiles.json"), "utf8")));
  const { dev, ino } = lstatSync(database, { bigint: true });
  return LogoutOperationSchema.parse({
    schemaVersion: 3, kind: "logout", phase: "incomplete", operationId: randomUUID(), profileId, sessionGeneration,
    source: { database: fileIdentityObservation({ device: dev, inode: ino }, { preserveSafeNumbers: true }) },
    at: systemClock.now().toISOString(),
  });
}

export function syntheticReleaseShutdownBackup({ backupDirectory, installationId, profileId }: Awaited<ReturnType<typeof stoppedReleaseWorkspace>>,
  createdAt: string) {
  mkdirSync(backupDirectory, { recursive: true, mode: 0o700 });
  const bytes = Buffer.from("synthetic shutdown copy");
  const digest = { byteSize: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  const binding = { installationId, profileId };
  const authority = { ...binding, authorityGeneration: 1, pageCount: 1, authorityContentFingerprint: "a".repeat(64),
    applicationId: AUTHORITY_APPLICATION_ID, schemaVersion: CURRENT_AUTHORITY_SCHEMA_VERSION };
  const backupFileName = `authority-g1-${createdAt.replaceAll(/\D/gu, "")}-${randomUUID()}.shutdown.sqlite`;
  const manifest = { ...authority, ...digest, kind: "hrauto-authority-backup", manifestVersion: 4, backupFileName, createdAt,
    sourceDatabaseIdentity: authoritySourceDatabaseIdentity({ kind: "profile", binding }),
    logFiles: { timeline: digest, dashboard: digest },
    verification: { ...authority, observedAt: createdAt, state: "verified", observedFrom: "backup-copy", quickCheck: "ok",
      foreignKeyViolations: 0, invariantViolations: [], exactTableRegistry: true } };
  const path = join(backupDirectory, backupFileName);
  for (const suffix of ["", ".timeline.db", ".dashboard.db"]) writeFileSync(path + suffix, bytes, { mode: 0o600 });
  writeFileSync(path + ".manifest.json", JSON.stringify(manifest), { mode: 0o600 });
}
