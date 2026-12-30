import { assertDisposableReplayWorkspace } from "../../src/backend/app/composition/dashboard/disposable-replay.js";
import { currentApplicationDataHostFacts, installedApplicationDataWorkspace } from "../../src/backend/app/config/launch-workspace.js";
import { probePrimaryDisplay } from "../../src/backend/app/host/primary-display.js";
import type { RuntimeAdmission } from "../../src/backend/storage/admission/admission.js";
import { startupStandingForProfile } from "../../src/backend/storage/maintenance/startup-person-stores.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../../src/backend/storage/source-closure.js";
import { hostConfigFacts } from "../../src/models/config/host-display.js";
import { hostAwareResolutionEnvironment } from "../../src/models/config/secrets.js";
import { readyPeople } from "../../src/models/profiles/profile.js";
import { adoptCopiedBrowserRoot, rebaseUpgradedCopy } from "../verify/disposable-clone-settings.js";
import { CopySigninError } from "./copy-signin-credentials.js";

const owner = "copy-signin";
const refusals = new Set(["admission-held", "external-settings-path-refused", "clone-root-refused", "upgrade-backup-unverified"].map(reason => `${owner}-${reason}`));

function soleOwner(machine: RuntimeAdmission): string | undefined {
  const { activeProfileId, profiles } = machine.readProfileRegistry(), person = readyPeople(profiles).at(0);
  if (profiles.length === 0) throw new CopySigninError(`${owner}-owner-unselected`);
  if (person === undefined || profiles.length !== 1 || person.credentialState !== "saved"
    || (activeProfileId !== null && activeProfileId !== person.profileId)
    || startupStandingForProfile(machine.lifetime, person.profileId)?.standing === "held") return undefined;
  const operations = machine.machine.readProfileOperations();
  if (operations.some(operation => operation.kind === "logout" && operation.phase !== "complete")) return undefined;
  if (activeProfileId === null || operations.some(operation => operation.kind === "sign-up")) throw new CopySigninError(`${owner}-owner-unselected`);
  return person.profileId;
}

export function adoptDisposableCopy(machine: RuntimeAdmission): void {
  const workspace = assertDisposableReplayWorkspace(machine.readInstallationContext()?.workspace);
  const profileId = soleOwner(machine);
  if (profileId === undefined) return;
  const sourceWorkspace = installedApplicationDataWorkspace(currentApplicationDataHostFacts(), "development");
  const host = hostConfigFacts(hostAwareResolutionEnvironment(probePrimaryDisplay));
  const person = machine.profiles.admitProfile(profileId);
  let retained = false;
  try {
    const target = { person, workspace, sourceWorkspace, host, owner };
    if (startupStandingForProfile(machine.lifetime, profileId)?.standing === "open") rebaseUpgradedCopy(target);
    adoptCopiedBrowserRoot(target);
  }
  catch (error) {
    retained = hasUnprovedSourceClosure(error);
    if (retained) throw retainAuthoritySourceClosure([error], { admission: person });
    if (error instanceof Error && refusals.has(error.message)) throw new CopySigninError(error.message);
    throw error;
  } finally { if (!retained) person.release(); }
}
