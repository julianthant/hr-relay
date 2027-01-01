import { profileBrowserClosure } from "../../runtime/browser/profile-browser-closure.js";
import { createBrowserRoots } from "../../storage/browser-roots.js";
import { closeArtifactWrites } from "../../storage/artifacts/content-addressed-artifact-writer.js";
import { enumerateProfileCredentialMembership, probeRetainedBrowsersClosed } from "../../storage/maintenance/profile-inventory.js";
import { assertLogoutResourcesClosed, assertShutdownResourcesClosed, retainedBrowserProfiles } from "../../storage/maintenance/profile-custody.js";
import { initialSettingsFileRecord } from "../../../models/config/settings.js";
import type { HostConfigFacts } from "../../../models/config/host-display.js";
import { resolveConfigWithProvenance } from "../config/resolve.js";
import { readSettings } from "../../runtime/settings/settings-runtime.js";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { RuntimeAdmission } from "../../storage/admission/admission.js";
import type { Clock } from "../../../rules/time/clock.js";
import { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";

export function composeProfileClosureInventory(input: Readonly<{ admission: RuntimeAdmission; database: AuthorityDatabase; hostFacts: HostConfigFacts; clock: Clock }>) {
  const prepare = async (admission: RuntimeAdmission,
    custody: ReturnType<AuthorityDatabase["custody"]["readProfileResourceCustody"]> | ReturnType<typeof AuthorityDatabase.stopped.readProfileMaintenanceInventory>,
    purpose: "logout" | "shutdown") => {
    if (purpose === "logout") assertLogoutResourcesClosed(custody);
    const settings = "settingsAuthority" in custody ? custody.settingsAuthority.state === "never-initialized" ? initialSettingsFileRecord().settings
      : custody.settingsAuthority.record.saved?.settings ?? custody.settingsAuthority.record.initialization.settings.settings
      : readSettings(input.database.authority).settings;
    const config = resolveConfigWithProvenance(settings, input.hostFacts, input.clock,
      { stateRoot: admission.stateRoot, artifactRoot: admission.artifactRoot }).config;
    if (admission === input.admission) verifyBrowserClosure(admission, custody, config.paths.browserProfileRoot);
    else await probeRetainedBrowsersClosed({ browserClosure: profileBrowserClosure, admission, custody, config,
      clock: input.clock, signal: new AbortController().signal });
    if (purpose === "shutdown") await admission.stopped.reclaimBeforeInventory(input.database);
    else if (admission !== input.admission) await admission.stopped.reclaimBeforeInventory();
    admission.assertReadable();
    enumerateProfileCredentialMembership(admission, custody, config.paths.browserProfileRoot, { ...profileBrowserClosure, shutdown: purpose === "shutdown" });
  };
  const prepareCurrent = async (purpose: "logout" | "shutdown"): Promise<void> => {
    input.admission.assertProfileRuntime();
    if (purpose === "shutdown") await closeArtifactWrites(input.admission);
    const custody = input.database.withAuthorityReadSnapshot(() => {
      const facts = input.database.custody.readProfileResourceCustody();
      if (purpose === "shutdown") assertShutdownResourcesClosed(facts, input.database.authority);
      return facts;
    });
    await prepare(input.admission, custody, purpose);
    input.admission.assertProfileRuntime();
    if (canonicalJsonStringify(input.database.custody.readProfileResourceCustody()) !== canonicalJsonStringify(custody)) throw new Error("profile-closure-source-changed");
  };
  return Object.freeze({
    prepare: () => prepareCurrent("logout"),
    prepareShutdown: () => prepareCurrent("shutdown"),
    async prepareStopped(admission: RuntimeAdmission): Promise<void> {
      admission.logout.assertPendingLogoutSettlementDatabase(join(admission.stateRoot, "state.db"));
      await prepare(admission, AuthorityDatabase.stopped.readProfileMaintenanceInventory(admission), "logout");
      admission.logout.assertPendingLogoutSettlementDatabase(join(admission.stateRoot, "state.db"));
    },
  });
}

class ProfileBrowserClosureUnprovedError extends Error {
  constructor(readonly code: "PROFILE_BROWSER_CLEANUP_UNPROVED" | "PROFILE_BROWSER_MEMBERSHIP_MISMATCH" | "PROFILE_BROWSER_LAUNCH_UNCLOSED"
    | "PROFILE_BROWSER_NATIVE_CUSTODY_RETAINED" | "PROFILE_BROWSER_SESSION_AHEAD" | "PROFILE_BROWSER_DIRECTORY_UNBOUND") {
    super("profile-closure-browser-custody-unproved");
    this.name = "ProfileBrowserClosureUnprovedError";
  }
}

function verifyBrowserClosure(admission: RuntimeAdmission,
  custody: ReturnType<AuthorityDatabase["custody"]["readProfileResourceCustody"]> | ReturnType<typeof AuthorityDatabase.stopped.readProfileMaintenanceInventory>,
  browserProfileRoot: string) {
  admission.assertProfileRuntime();
  const binding = admission.browserRegistry.captureBrowserRegistryContext(), document = createBrowserRoots(admission).inventory();
  const retained = retainedBrowserProfiles(admission.stateRoot, custody, browserProfileRoot, { browserClosure: profileBrowserClosure,
    registry: { machineRoot: binding.machineRoot, profileId: admission.profileBinding.profileId, roots: document.roots } })
    .filter(row => {
      if (lstatSync(row.profileDirectory, { throwIfNoEntry: false }) !== undefined) return true;
      if (!row.cleanupCompleted) throw new ProfileBrowserClosureUnprovedError("PROFILE_BROWSER_CLEANUP_UNPROVED");
      return document.roots.some(registered => registered.owner.kind === 'command' && registered.profileId === binding.profileId
        && registered.launch.state === 'closed' && registered.native === undefined && join(binding.machineRoot, registered.directory) === row.profileDirectory);
    });
  const rows = document.roots.filter(row => row.profileId === binding.profileId);
  if (rows.length !== retained.length) throw new ProfileBrowserClosureUnprovedError("PROFILE_BROWSER_MEMBERSHIP_MISMATCH");
  for (const row of rows) {
    if (row.launch.state !== "closed") throw new ProfileBrowserClosureUnprovedError("PROFILE_BROWSER_LAUNCH_UNCLOSED");
    if (row.native !== undefined) throw new ProfileBrowserClosureUnprovedError("PROFILE_BROWSER_NATIVE_CUSTODY_RETAINED");
    if (row.sessionGeneration > binding.sessionGeneration) throw new ProfileBrowserClosureUnprovedError("PROFILE_BROWSER_SESSION_AHEAD");
    if (!retained.some(profile => profile.profileDirectory === join(binding.machineRoot, row.directory))) throw new ProfileBrowserClosureUnprovedError("PROFILE_BROWSER_DIRECTORY_UNBOUND");
  }
  admission.assertProfileRuntime();
}
