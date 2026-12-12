import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { readLocalDebugLog } from "../../src/backend/storage/events/local-debug-log.js";
import { systemClock } from "../../src/rules/time/clock.js";
import { benchServeEnvironment } from "./clone-browser.js";
import type { CheckpointStore } from "./dashboard-checkpoint-store.js";
import { G4LogRunSchema } from "./read-lanes-log-push.js";
import { seedLogTarget } from "./seeded-store.js";

export type Stage = { name: string; ms: number };

export function observeUpgrade(workspace: string, stages: Stage[]) {
  const root = join(workspace, ".tracker", "data");
  const read = () => {
    const log = readLocalDebugLog(root);
    return log.state === "present" ? log.records : [];
  };
  const previous = new Set(read().map(row => row.eventId));
  return () => {
    const end = systemClock.nowMs();
    const events = read().filter(row => !previous.has(row.eventId) && row.payload.event.area === "profile-startup-upgrade");
    for (const [index, row] of events.entries()) {
      const next = events[index + 1];
      const name = z.enum(["inspection", "admission", "backup-closure", "backup", "migration", "readback", "compaction-failed"]).parse(row.payload.event.reason);
      if (name === "admission" && next?.payload.event.reason !== "backup-closure") throw new Error("speed-profile-upgrade-admission-incomplete");
      stages.push({ name, ms: (next === undefined ? end : Date.parse(next.recordedAt)) - Date.parse(row.recordedAt) });
    }
  };
}

export async function logTarget(store: CheckpointStore) {
  if (store.signin !== undefined) seedLogTarget(store.workspace);
  const { openReadOnlyDatabase } = await import("../../src/backend/storage/sqlite/readonly-authority-snapshot.js");
  const database = openReadOnlyDatabase(join(store.workspace, ".tracker", "data", "profiles", store.profileId, "state.db"), 250);
  try {
    return G4LogRunSchema.parse(database.prepare(`SELECT id AS runId, local_day AS day FROM runs
      WHERE state = 'terminal' AND dry_run = 1 ORDER BY enqueued_at DESC, id DESC LIMIT 1`).get());
  } finally { database.close(); }
}

export function settingsSamples(store: CheckpointStore) {
  const entry = fileURLToPath(new URL("./speed-profile-settings.ts", import.meta.url));
  const output = execFileSync(process.execPath, ["--import", "tsx", entry, store.workspace], {
    env: benchServeEnvironment(store.workspace, store.signin !== undefined), encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
  });
  return z.array(z.number().nonnegative()).length(20).parse(JSON.parse(output));
}
