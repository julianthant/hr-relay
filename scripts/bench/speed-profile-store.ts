import { execFileSync } from "node:child_process";
import { constants, copyFileSync, cpSync, lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { readLocalDebugLog } from "../../src/backend/storage/events/local-debug-log.js";
import { hasUnprovedSourceClosure } from "../../src/backend/storage/source-closure.js";
import { systemClock } from "../../src/rules/time/clock.js";
import { benchServeEnvironment } from "./clone-browser.js";
import type { CheckpointStore } from "./dashboard-checkpoint-store.js";
import { prepareBenchProfile, refuseBenchKeychainWrites, withBenchRun, type UpgradeObserver } from "./profile-clone.js";
import { isSeededStoreWorkspace, SEEDED_STORE_PREFIX } from "./seeded-store-binding.js";
import { G4LogRunSchema } from "./read-lanes-log-push.js";

export type Stage = { name: string; ms: number };

type UpgradeKind = "migration" | "continuation";
type Marker = { name: string; at: number };
const migration = ["admission", "backup-closure", "backup", "migration", "readback"];

export function upgradeStages(plan: UpgradeKind[], events: Marker[], end: number): Stage[] {
  const stages: Stage[] = [];
  let index = 0;
  for (const kind of plan) {
    const expected = kind === "migration" ? [...migration] : ["admission"];
    if (kind === "migration" && events[index + migration.length]?.name === "compaction-failed") expected.push("compaction-failed");
    for (const name of expected) {
      const current = events[index++];
      if (current?.name !== name) throw new Error("speed-profile-upgrade-admission-incomplete");
      const ms = (events[index]?.at ?? end) - current.at;
      if (!Number.isFinite(ms) || ms < 0) throw new Error("speed-profile-upgrade-time-invalid");
      if (kind === "migration") stages.push({ name, ms });
    }
  }
  if (index !== events.length) throw new Error("speed-profile-upgrade-admission-incomplete");
  return stages;
}

async function inspectUpgrades(workspace: string, lock: Parameters<UpgradeObserver>[1]) {
  const { withStoppedMachineStorage } = await import("../../src/backend/app/composition/storage-compose.js");
  const { AuthorityDatabase } = await import("../../src/backend/storage/sqlite/authority-database.js");
  const { CURRENT_AUTHORITY_SCHEMA_VERSION } = await import("../../src/backend/storage/sqlite/migrations.js");
  return AuthorityDatabase.stopped.withUpgradeInspections(() => withStoppedMachineStorage(workspace, lock, async machine => {
    const plan: UpgradeKind[] = [];
    for (const id of machine.machine.readStartupProfileIds()) {
      const inspection = AuthorityDatabase.stopped.inspectRegisteredPersonAtStartup(machine, id);
      if (inspection.schemaVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION) plan.push("migration");
      else if (inspection.requiresContinuation) plan.push("continuation");
    }
    return plan;
  }));
}

export function observeUpgrade(record: (stages: Stage[], pending: boolean) => void): UpgradeObserver {
  return async (workspace, lock) => {
    const plan = await inspectUpgrades(workspace, lock);
    const root = join(workspace, ".tracker", "data");
    const read = () => {
      const log = readLocalDebugLog(root);
      return log.state === "present" ? log.records : [];
    };
    const previous = new Set(read().map(row => row.eventId));
    return () => {
      const end = systemClock.nowMs();
      const events = read().filter(row => !previous.has(row.eventId) && row.payload.event.area === "profile-startup-upgrade")
        .map(row => ({ name: z.string().parse(row.payload.event.reason), at: Date.parse(row.recordedAt) }));
      record(upgradeStages(plan, events, end), plan.includes("migration"));
    };
  };
}

export async function withLogCopy(source: string, run: (workspace: string, retain: () => void) => Promise<void>) {
  const { copyDisposableProfile, rebindControlWorkspace } = await import("../verify/prelogin-rehearsal.js");
  const prepareAndRun = async (workspace: string, retain: () => void) => {
    rebindControlWorkspace(workspace, workspace);
    await prepareBenchProfile(workspace);
    await run(workspace, retain);
  };
  if (!isSeededStoreWorkspace(source)) {
    return withBenchRun(async (workspace, retain) => {
      copyDisposableProfile(source, workspace, "tracker");
      await prepareAndRun(workspace, retain);
    });
  }
  const { PREVIEW_FOLDER_MARKERS } = await import("../../src/backend/app/config/launch-workspace.js");
  const workspace = mkdtempSync(join(realpathSync(tmpdir()), SEEDED_STORE_PREFIX));
  let retained = false;
  try {
    const marker = PREVIEW_FOLDER_MARKERS.store;
    copyFileSync(join(source, marker), join(workspace, marker));
    cpSync(join(source, ".tracker"), join(workspace, ".tracker"), {
      recursive: true, mode: constants.COPYFILE_FICLONE,
      filter(path) {
        if (lstatSync(path).isSymbolicLink()) throw new Error("speed-profile-log-copy-symlink");
        return true;
      },
    });
    await refuseBenchKeychainWrites();
    await prepareAndRun(workspace, () => { retained = true; });
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) retained = true;
    throw error;
  } finally {
    if (retained) process.stderr.write(`Speed log copy retained for closure verification at ${workspace}\n`);
    else rmSync(workspace, { recursive: true, force: true });
  }
}

export async function logTarget(store: CheckpointStore) {
  const { openReadOnlyDatabase } = await import("../../src/backend/storage/sqlite/readonly-authority-snapshot.js");
  const database = openReadOnlyDatabase(join(store.workspace, ".tracker", "data", "profiles", store.profileId, "state.db"), 250);
  try {
    const row = database.prepare(`SELECT id AS runId, local_day AS day FROM runs
      WHERE state = 'terminal' AND dry_run = 1 ORDER BY enqueued_at DESC, id DESC LIMIT 1`).get();
    if (row === undefined) throw new Error("speed-profile-log-target-missing");
    return G4LogRunSchema.parse(row);
  } finally { database.close(); }
}

export function settingsSamples(store: Pick<CheckpointStore, "workspace" | "signin">) {
  const entry = fileURLToPath(new URL("./speed-profile-settings.ts", import.meta.url));
  const output = execFileSync(process.execPath, ["--import", "tsx", entry, store.workspace], {
    env: benchServeEnvironment(store.workspace, store.signin !== undefined), encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
  });
  return z.array(z.number().nonnegative()).length(20).parse(JSON.parse(output));
}
