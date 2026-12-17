import { fileStatus } from "./file-identity.js";
import { parseStoppedBrowserRootUpgradeSource, BrowserRootSchema, BrowserRootsSchema, type BrowserRoot, type BrowserRootsDocument } from "./browser-root-contract.js";
import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import type { Clock } from "../../rules/time/clock.js";
import { join, relative, sep } from "node:path";
import type { RuntimeAdmission } from "./admission/admission.js";
import { requireStoppedControlProfileInventory, type StoppedControlProfileInventory } from "./admission/installation.js";
import { retainedBrowserProfiles, assertCredentialCopyResourcesClosed } from "./maintenance/profile-custody.js";
import { resolveConfigWithProvenance } from "../app/config/resolve.js";
import { initialSettingsFileRecord } from "../../models/config/settings.js";
import { AuthorityDatabase } from "./sqlite/authority-database.js";
import { sameDirectory, fileIdentityObservation } from "./configuration/credential-safe-file.js";
import { privatePathRejects } from "./private-path.js";
import { hasUnprovedSourceClosure, retainUnprovedSourceOwners } from "./source-closure.js";
import { BrowserRootUnavailableError } from "./browser-root-launch.js";
import { digest, increment, recoverLaunch } from "./browser-root-rows.js";
import { ProfileCustodyUnavailableError, workerProfileDirectory, runNativeBrowserProbe, profileReservations,
  assertPrivateProfilePath, type BrowserProfileProbeOptions } from "./browser-profile-paths.js";

const RelativePath = BrowserRootSchema.shape.directory;
const Launch = BrowserRootSchema.shape.launch;
function assertRetainedSystems(workerPath: string, retained: ReturnType<typeof retainedBrowserProfiles>) {
  for (const system of readdirSync(workerPath)) {
    if (!retained.some(row => row.profileDirectory === join(workerPath, system))) throw new BrowserRootUnavailableError();
  }
}

function assertRetainedRoots(bases: Set<string>, source: { stateRoot: string }, retained: ReturnType<typeof retainedBrowserProfiles>) {
  for (const base of bases) {
    assertPrivateProfilePath(source.stateRoot, base);
    if (fileStatus(base, true) === undefined) continue;
    for (const worker of readdirSync(base)) {
      if (!/^w[1-9]\d*$/u.test(worker)) throw new BrowserRootUnavailableError();
      const workerPath = join(base, worker); assertPrivateProfilePath(base, workerPath);
      assertRetainedSystems(workerPath, retained);
    }
  }
}

export function planStoppedBrowserRoots(admission: RuntimeAdmission, claim: StoppedControlProfileInventory,
  plan: Readonly<{ nextGeneration: number; nextHandle: number; clock: Clock }>): BrowserRootsDocument {
  let { nextGeneration, nextHandle } = plan;
  const { clock } = plan;
  const source = admission.stopped.readStoppedControlCredentialInventorySource(claim);
  if (source !== requireStoppedControlProfileInventory(claim)) throw new BrowserRootUnavailableError();
  source.assertHeld(); source.lifetime.assertSourceCustody();
  const custody = AuthorityDatabase.stopped.readProfileMaintenanceInventory(admission);
  assertCredentialCopyResourcesClosed(custody);
  const settings = custody.settingsAuthority.state === "never-initialized" ? initialSettingsFileRecord().settings
    : custody.settingsAuthority.record.saved?.settings ?? custody.settingsAuthority.record.initialization.settings.settings;
  const config = resolveConfigWithProvenance(settings, { primaryDisplay: null }, clock,
    { stateRoot: source.stateRoot, artifactRoot: source.artifactRoot }).config;
  const retained = retainedBrowserProfiles(source.stateRoot, custody, config.paths.browserProfileRoot, { browserClosure: { workerDirectory: workerProfileDirectory } });
  const roots: BrowserRoot[] = [];
  const relativePath = (path: string) => RelativePath.parse(relative(source.machineRoot, path).split(sep).join("/"));
  const bases = new Set([config.paths.browserProfileRoot, ...custody.configSnapshots.map(snapshot => snapshot.config.paths.browserProfileRoot)
    .filter(path => path.startsWith(`${source.stateRoot}${sep}`)), ...retained.map(row => row.profileRoot)]);
  assertRetainedRoots(bases, source, retained);
  for (const profile of retained) {
    assertPrivateProfilePath(profile.profileRoot, profile.profileDirectory);
    const file = fileStatus(profile.profileDirectory, true);
    if (file === undefined) { if (!profile.cleanupCompleted) throw new BrowserRootUnavailableError(); continue; }
    if (!file.isDirectory() || file.isSymbolicLink() || privatePathRejects(profile.profileDirectory, file, "private")) throw new BrowserRootUnavailableError();
    const slot = custody.slots.find(row => profile.profileDirectory.startsWith(join(profile.profileRoot, `w${String(row.ordinal)}`) + sep));
    if (slot === undefined) throw new BrowserRootUnavailableError();
    const launch = Launch.parse({ launchId: randomUUID(), generation: nextGeneration++, state: "unknown" });
    const row = BrowserRootSchema.parse({ handle: nextHandle++, profileId: source.binding.profileId, profileRoot: relativePath(profile.profileRoot), directory: relativePath(profile.profileDirectory),
      owner: { kind: "worker", workerId: slot.workerId, workflowId: slot.workflow, ordinal: slot.ordinal },
      sessionGeneration: source.sessionGeneration, credentialFingerprint: null, launch,
      native: { operationId: source.conversionOperationId, launchId: randomUUID(), generation: nextGeneration++,
        source: fileIdentityObservation({ device: file.dev, inode: file.ino }), priorLaunchDigest: digest(launch), phase: "probing" } });
    roots.push(row);
  }
  source.revalidateSource(); source.assertHeld();
  return BrowserRootsSchema.parse({ schemaVersion: 3, installationId: source.binding.installationId, revision: 0, nextHandle, nextGeneration, roots });
}

function stoppedProbe(source: ReturnType<RuntimeAdmission["stopped"]["readStoppedControlCredentialInventorySource"]>, options: BrowserProfileProbeOptions, current: () => void) {
  return async (directory: string) => {
    current();
    let plan = source.browserPlan();
    if (plan === undefined) throw new BrowserRootUnavailableError();
    const row = plan.roots.find(row => row.directory === directory);
    if (row?.native === undefined || row.profileId !== source.binding.profileId || row.native.operationId !== source.conversionOperationId) throw new BrowserRootUnavailableError();
    const path = join(source.machineRoot, directory), before = fileStatus(path);
    if (!sameDirectory({ device: before.dev, inode: before.ino }, row.native.source) || !before.isDirectory() || before.isSymbolicLink()) throw new BrowserRootUnavailableError();
    if (profileReservations.has(path)) throw new ProfileCustodyUnavailableError();
    profileReservations.add(path);
    try {
      const probing = { ...row, native: { ...row.native, priorLaunchDigest: digest(row.launch), phase: "probing" as const } };
      const intended = parseStoppedBrowserRootUpgradeSource({ ...plan, revision: increment(plan.revision),
        roots: plan.roots.map(value => value.directory === directory ? probing : value) });
      source.publishBrowserPlan(plan, intended); plan = intended;
      current();
      await runNativeBrowserProbe(join(source.machineRoot, row.profileRoot), path, options);
      current(); const after = fileStatus(path);
      if (after.dev !== before.dev || after.ino !== before.ino) throw new BrowserRootUnavailableError();
      const observed = { ...probing, native: { ...probing.native, phase: "observed" as const } };
      const closed = { ...observed, launch: recoverLaunch(observed) };
      source.publishBrowserPlan(plan, parseStoppedBrowserRootUpgradeSource({ ...plan, revision: increment(plan.revision),
        roots: plan.roots.map(value => value.directory === directory ? closed : value) }));
    } finally { profileReservations.delete(path); }
  };
}

export async function probeStoppedControlBrowserRoots(admission: RuntimeAdmission, claim: StoppedControlProfileInventory, options: BrowserProfileProbeOptions): Promise<void> {
  const source = admission.stopped.readStoppedControlCredentialInventorySource(claim);
  if (source !== requireStoppedControlProfileInventory(claim)) throw new BrowserRootUnavailableError();
  const current = () => { source.assertHeld(); source.revalidateSource(); source.lifetime.assertSourceCustody(); };
  try {
    current();
    const initial = source.browserPlan();
    if (initial === undefined) throw new BrowserRootUnavailableError();
    const directories = initial.roots.filter(row => row.profileId === source.binding.profileId).map(row => row.directory);
    const probe = stoppedProbe(source, options, current);
    for (const directory of directories) await probe(directory);
    current();
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) {
      admission.retainSourceClosure(error);
      source.retainSourceClosure(error);
      source.lifetime.retainSourceClosure(error);
      retainUnprovedSourceOwners(error, { admission, directory: { source } });
    }
    throw error;
  }
}
