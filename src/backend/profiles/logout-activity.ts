import type { ProfileBusyCounts } from "../../models/profiles/public-profile.js";
import type { RuntimeAdmission } from "../storage/admission/admission.js";
import { RuntimeCustodyUncertainError } from "../storage/maintenance/startup-person-stores.js";
import type { Owned } from "./profile-runtime.js";

export type Resources = ReadonlyMap<string, { ordinary?: Owned; settlement?: Pick<Owned, "admission" | "credentials"> }>;

export function createLogoutActivity(
  resources: Resources,
  coldLogouts: ReadonlyMap<string, { state: string; error?: unknown; busy?: ProfileBusyCounts | false }>,
  busyCounts: (profileId: string) => ProfileBusyCounts | undefined,
) {
  return {
    busyCounts,
    hasUnquiescedWork: (profileId: string) => {
      const resource = resources.get(profileId), entry = resource?.ordinary;
      if (entry === undefined) {
        const cold = coldLogouts.get(profileId);
        if (cold === undefined) throw new Error("profile-resource-custody-unavailable");
        if (cold.state === "failed") throw cold.error;
        return cold.state !== "ready" || cold.busy !== false;
      }
      if (entry.activity === undefined) throw new Error("profile-resource-custody-unavailable");
      if (entry.preparation?.state === "failed") throw entry.preparation.error;
      if (entry.logout !== undefined) return entry.preparation?.state !== "ready" || entry.logout.busy !== false;
      return entry.activity.hasUnquiescedWork(profileId) || entry.preparation?.state !== "ready";
    },
    requestCancellation: (profileId: string) => {
      const entry = resources.get(profileId)?.ordinary;
      if (entry?.activity === undefined) {
        if (coldLogouts.has(profileId)) return;
        throw new Error("profile-resource-custody-unavailable");
      }
      if (entry.state === "open") entry.state = "closing";
      entry.activity.requestCancellation(profileId);
    },
  };
}

function assertNoContextOpening(entry: Owned | undefined): void {
  if (entry?.contextOpening !== undefined) throw new RuntimeCustodyUncertainError([new Error("profile-account-closure-unproved")]);
}

export function closeStorage(resources: Resources, profileId: string, admission: RuntimeAdmission): void {
  const resource = resources.get(profileId), settlement = resource?.settlement;
  if (settlement?.admission === admission) {
    return;
  }
  const entry = resource?.ordinary;
  assertNoContextOpening(entry);
  if (entry === undefined || entry.admission !== admission) {
    if (entry?.context !== undefined && entry.state !== "closed") throw new RuntimeCustodyUncertainError([new Error("profile-resource-owner-mismatch")]);
    return;
  }
  closePreparedStorage(entry);
}

function closePreparedStorage(entry: Owned): void {
  if (entry.context !== undefined && entry.state !== "closed") {
    if (entry.preparation?.state === "failed") throw new RuntimeCustodyUncertainError([entry.preparation.error]);
    if (entry.preparation?.state !== "ready") throw new RuntimeCustodyUncertainError([new Error("profile-account-closure-unproved")]);
    try { entry.context.database.close(); }
    catch (error) { throw new RuntimeCustodyUncertainError([error]); }
    entry.state = "closed";
  }
}
