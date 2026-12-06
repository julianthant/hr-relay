import { lstatSync } from "node:fs";
import { join } from "node:path";
import { profileAccount, PublicProfileStateSchema } from "../../../../models/profiles/public-profile.js";
import { RuntimeAdmission } from "../../../storage/admission/admission.js";
import { acquireInstallation } from "../../../storage/admission/installation.js";
import type { RuntimeLifetimeLock } from "../../../storage/admission/lifetime-lock.js";
import { openReadLane, preparePreviewReadLane, readLaneLogSources } from "../../../storage/sqlite/read-lane-admission.js";
import { mergePreviewTimeline } from "./preview-timeline.js";
import type { StartupCleanup } from "./runtime-contracts.js";

export type PreviewStore = Extract<ReturnType<typeof openPreviewStore>, { database: unknown }>;

export function openPreviewStore(workspace: string, lock: RuntimeLifetimeLock, cleanups: StartupCleanup[]) {
  // An unseeded launcher store still serves the first-run screen, without initializing an installation.
  if (lstatSync(join(workspace, ".tracker"), { throwIfNoEntry: false }) === undefined) {
    return { profile: PublicProfileStateSchema.parse({ state: "signed-out", signUpRequired: true }) };
  }
  // Bind custody without running the installed profile’s startup recovery or cleanup.
  lock.initializeWorkspace(workspace, () => lock.assertStartupWorkspace(workspace));
  const machine = RuntimeAdmission.fromInstallationLease(acquireInstallation(workspace, "shared", lock, {
    machine: true, readonlyControl: true,
  }));
  cleanups.push(() => machine.release());
  const registry = machine.readProfileRegistry();
  if (registry.activeProfileId === null) {
    return { profile: PublicProfileStateSchema.parse({ state: "signed-out", signUpRequired: registry.profiles.length === 0 }) };
  }
  const row = registry.profiles.find(person => person.profileId === registry.activeProfileId);
  if (row?.lifecycle !== "ready") throw new Error("preview-profile-not-ready");
  const admission = machine.admitProfile(row.profileId);
  cleanups.push(() => admission.release());
  const { lane, archiveEvents } = preparePreviewReadLane(admission);
  const { native: database, history } = openReadLane(lane, 500);
  cleanups.push(() => database.close());
  const retain = (resource: Readonly<{ close(): void }>) => { cleanups.push(() => resource.close()); };
  const logSources = readLaneLogSources(lane.start, 500, retain);
  const timeline = mergePreviewTimeline(logSources.timeline(), archiveEvents);
  const logs = { ...logSources, timeline: () => timeline };
  const account = profileAccount(row, () => "unknown");
  const profile = PublicProfileStateSchema.parse({
    state: "active", profileId: row.profileId, duoState: row.duoState, epoch: registry.sessionGeneration, account,
  });
  return { profile, account, admission, database, history, logs, lane, retain };
}
