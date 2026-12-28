import { assertDisposableReplayWorkspace } from "../../src/backend/app/composition/dashboard/disposable-replay.js";
import { currentApplicationDataHostFacts, installedApplicationDataWorkspace } from "../../src/backend/app/config/launch-workspace.js";
import { probePrimaryDisplay } from "../../src/backend/app/host/primary-display.js";
import type { RuntimeAdmission } from "../../src/backend/storage/admission/admission.js";
import { startupStandingForProfile } from "../../src/backend/storage/maintenance/startup-person-stores.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../../src/backend/storage/source-closure.js";
import { hostConfigFacts } from "../../src/models/config/host-display.js";
import { hostAwareResolutionEnvironment } from "../../src/models/config/secrets.js";
import { adoptCopiedBrowserRoot } from "../verify/disposable-clone-settings.js";
import { CopySigninError } from "./copy-signin-credentials.js";

const owner = "copy-signin";
const refusals = new Set(["admission-held", "external-settings-path-refused", "clone-root-refused"].map(reason => `${owner}-${reason}`));

export function adoptDisposableCopy(machine: RuntimeAdmission): void {
  const workspace = assertDisposableReplayWorkspace(machine.readInstallationContext()?.workspace);
  const { activeProfileId, profiles } = machine.readProfileRegistry();
  if (activeProfileId === null || startupStandingForProfile(machine.lifetime, activeProfileId)?.standing === "held"
    || !profiles.some(row => row.profileId === activeProfileId && row.lifecycle === "ready" && row.credentialState === "saved")) return;
  const sourceWorkspace = installedApplicationDataWorkspace(currentApplicationDataHostFacts(), "development");
  const host = hostConfigFacts(hostAwareResolutionEnvironment(probePrimaryDisplay));
  const person = machine.profiles.admitProfile(activeProfileId);
  let retained = false;
  try { adoptCopiedBrowserRoot({ person, workspace, sourceWorkspace, host, owner }); }
  catch (error) {
    retained = hasUnprovedSourceClosure(error);
    if (retained) throw retainAuthoritySourceClosure([error], { admission: person });
    if (error instanceof Error && refusals.has(error.message)) throw new CopySigninError(error.message);
    throw error;
  } finally { if (!retained) person.release(); }
}
