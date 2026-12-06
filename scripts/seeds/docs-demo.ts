import { mkdirSync, lstatSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { docsDemoRegistryBinding } from "../../src/backend/app/composition/dashboard/runtime-contracts.js";
import { docsDemo, docsDemoTemporaryRoot, docsDemoWorkspace, hasDocsDemoMarker } from "../../src/backend/app/config/demo-profile.js";
import { useCopySigninFixtureWorkspace } from "../../src/backend/app/config/runtime-isolation.js";
import type { RuntimeAdmission } from "../../src/backend/storage/admission/admission.js";
import { acquireEntrypointAdmission } from "../../src/backend/storage/admission/bootstrap-admission.js";
import { acquireRuntimeLifetimeLock } from "../../src/backend/storage/admission/lifetime-lock.js";
import { noSymlinkAncestry, statDirectory, withOperationProof } from "../../src/backend/storage/configuration/credential-safe-file.js";
import { seedIsolatedHistory } from "../../src/backend/storage/maintenance/isolated-history-import.js";
import { hasUnprovedSourceClosure } from "../../src/backend/storage/source-closure.js";
import { runtimeProfiles } from "../../src/models/config/define-runtime-isolation.js";
import { systemClock } from "../../src/rules/time/clock.js";
import { assertCopySigninFixture } from "../profiles/copy-signin.js";
import { everydayHistory, seedDemoContent } from "./everyday.js";
import { signUpSeedProfile, withSeedDatabase } from "./seed-profile.js";

export { demoDuo } from "./seed-profile.js";

export const demoCopy = "development";
export const demoPorts = runtimeProfiles[demoCopy];

export { docsDemoWorkspace as demoWorkspace };

function initializeWorkspace(workspace: string): void {
  const parent = dirname(workspace);
  if (lstatSync(parent, { throwIfNoEntry: false }) === undefined) mkdirSync(parent, { mode: 0o700 });
  noSymlinkAncestry(parent, new Map());
  statDirectory(parent, "docs demo", 0o700);
  if (lstatSync(workspace, { throwIfNoEntry: false }) !== undefined) return;
  mkdirSync(workspace, { mode: 0o700 });
  writeFileSync(join(workspace, docsDemo.marker), docsDemo.markerValue, { mode: 0o600, flag: "wx" });
}

export function bindDemoWorkspace(workspace: string): void {
  if (workspace !== docsDemoWorkspace()) throw new Error("docs-demo-workspace-refused");
  noSymlinkAncestry(workspace, new Map());
  statDirectory(workspace, "docs demo workspace", 0o700);
  assertCopySigninFixture(demoCopy, workspace, docsDemoTemporaryRoot());
  if (!hasDocsDemoMarker(workspace)) throw new Error("docs-demo-marker-missing");
  useCopySigninFixtureWorkspace(workspace);
}

async function demoProfileId(machine: RuntimeAdmission, at: string): Promise<string> {
  if (machine.readProfileRegistry().profiles.length === 0) return signUpSeedProfile(machine, at);
  const existing = docsDemoRegistryBinding(machine);
  if (existing === undefined) throw new Error("docs-demo-profile-invalid");
  return existing.profileId;
}

export async function seedDemoProfile(): Promise<void> {
  const lifetime = await acquireRuntimeLifetimeLock(demoPorts.lockPort);
  let retain = false;
  try {
    const workspace = docsDemoWorkspace();
    initializeWorkspace(workspace);
    bindDemoWorkspace(workspace);
    const machine = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
    try {
      const now = systemClock.now(), at = now.toISOString();
      const profileId = await demoProfileId(machine, at);
      const admission = machine.profiles.admitProfile(profileId);
      try {
        withOperationProof(() => withSeedDatabase(admission, { now, epoch: machine.readProfileRegistry().sessionGeneration },
          database => seedDemoContent(database.authority, { now, profileId })));
        await withOperationProof(() => seedIsolatedHistory(admission, demoCopy, everydayHistory(now, profileId)));
      } finally { admission.release(); }
    } finally { machine.release(); }
  } catch (error) {
    retain = hasUnprovedSourceClosure(error);
    throw error;
  } finally { if (!retain) await lifetime.close(); }
}
