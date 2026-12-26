import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { applicationDataWorkspace, rebuildRuntimeIsolation } from "../../src/backend/app/config/runtime-isolation.js";
import { noSymlinkAncestry, readPrivateFile } from "../../src/backend/storage/configuration/credential-safe-file.js";
import { privatePathRejects } from "../../src/backend/storage/private-path.js";
import { backupCounts, parseCurrentBackupManifest } from "../../src/backend/storage/sqlite/backup-manifests.js";
import { verifyBackupBytesAtPath, verifyBackupLogFiles } from "../../src/backend/storage/sqlite/backup-service.js";
import { authoritySourceDatabaseIdentity } from "../../src/backend/storage/sqlite/database-identity.js";
import { systemClock } from "../../src/rules/time/clock.js";
import { assertNoQuitHold, createQuitHold, ProductionQuitHoldError } from "./production-quit-hold.js";

export { ProductionQuitHoldError } from "./production-quit-hold.js";

const Installation = z.strictObject({ schemaVersion: z.literal(1), installationId: z.uuid(), workspace: z.string().min(1) });

function readEvidence(path: string): unknown {
  const file = readPrivateFile(path, { label: "lock", maxBytes: 64_000 });
  if (file === undefined) throw new Error("Missing shutdown evidence.");
  const evidence: unknown = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(file.bytes));
  return evidence;
}

function installationIdAt(workspace: string) {
  const control = join(workspace, ".tracker", "control");
  noSymlinkAncestry(control, new Map());
  const installed = Installation.parse(readEvidence(join(control, "installation.json")));
  if (installed.workspace !== workspace) throw new Error("Unexpected shutdown installation.");
  return installed.installationId;
}

function manifests(directory: string) {
  if (!noSymlinkAncestry(directory, new Map())) return [];
  if (privatePathRejects(directory, lstatSync(directory), "group-write")) throw new Error("Unsafe shutdown backup directory.");
  return readdirSync(directory).filter(name => name.endsWith(".shutdown.sqlite.manifest.json") && backupCounts(join(directory, name)));
}

export function assertNoOutstandingShutdownQuit() {
  assertNoQuitHold(applicationDataWorkspace(), installationIdAt);
}

export async function verifyStoppedShutdown(assertStopped: () => void, completeQuit?: (assertStopped: () => void) => Promise<void>) {
  assertStopped();
  if (completeQuit !== undefined) await completeQuit(assertStopped);
  assertStopped();
  assertNoOutstandingShutdownQuit();
}

interface QuitBinding {
  profileId: string;
  epoch: number;
  runtimeGeneration: number;
  commandId: string;
  requestedAt: string;
}

export function beginShutdownQuit(binding: QuitBinding) {
  const { profileId, requestedAt } = binding;
  const workspace = applicationDataWorkspace();
  assertNoQuitHold(workspace, installationIdAt);
  const installationId = installationIdAt(workspace);
  z.uuid().parse(profileId);
  const directory = join(workspace, rebuildRuntimeIsolation.stateRoot, "profiles", profileId, "backups", "authority");
  const prior = manifests(directory).sort();
  const hold = createQuitHold({ schemaVersion: 1, workspace, installationId, ...binding, prior });
  const assertHeld = () => {
    hold.assertHeld();
    if (applicationDataWorkspace() !== workspace || installationIdAt(workspace) !== installationId) {
      throw new ProductionQuitHoldError("The release quit installation changed.");
    }
  };
  let completionStarted = false;
  return {
    assertHeld,
    clearRejected() {
      assertHeld();
      hold.clear();
    },
    async complete(assertStopped: () => void) {
      if (completionStarted) throw new ProductionQuitHoldError("This quit's backup proof has already been attempted.");
      completionStarted = true;
      try {
        assertStopped();
        assertHeld();
        await verifyShutdownBackup(directory, { installationId, profileId, requestedAt, prior });
        assertStopped();
        assertHeld();
        hold.clear();
      } catch (cause) {
        throw new ProductionQuitHoldError("Could not verify the shutdown backup and stopped custody for this quit.", cause);
      }
    },
  };
}

async function verifyShutdownBackup(directory: string, { installationId, profileId, requestedAt, prior }: {
  installationId: string; profileId: string; requestedAt: string; prior: readonly string[];
}) {
  const previous = new Set(prior);
  const added = manifests(directory).filter(name => !previous.has(name));
  if (added.length !== 1) throw new Error("Expected one new shutdown backup.");
  const [name] = added;
  const source = authoritySourceDatabaseIdentity({ kind: "profile", binding: { installationId, profileId } });
  const manifest = parseCurrentBackupManifest(readEvidence(join(directory, name)));
  const created = Date.parse(manifest.createdAt), observed = Date.parse(manifest.verification.observedAt);
  const stem = `authority-g${manifest.authorityGeneration}-${manifest.createdAt.replaceAll(/\D/gu, "")}-`;
  if (manifest.profileId !== profileId || manifest.installationId !== installationId || manifest.sourceDatabaseIdentity !== source
    || name !== `${manifest.backupFileName}.manifest.json` || !name.startsWith(stem)
    || !z.uuid().safeParse(name.slice(stem.length, -".shutdown.sqlite.manifest.json".length)).success
    || !(Date.parse(requestedAt) <= created && created <= observed && observed <= systemClock.nowMs())) {
    throw new Error("Shutdown backup does not match the accepted quit.");
  }
  const path = join(directory, manifest.backupFileName), stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || privatePathRejects(path, stat, "private")) throw new Error("Unsafe shutdown copy.");
  await verifyBackupBytesAtPath(path, manifest);
  await verifyBackupLogFiles(path, manifest);
}
