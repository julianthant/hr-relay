import { operatorFailureSentence } from "../../../models/failures/error-catalog.js";
import { readyPeopleSentence } from "../../../models/failures/error-catalog-profile.js";
import type { PublicProfileState } from "../../../models/profiles/public-profile.js";
import { unreadableSaveMessage } from "../../../models/runtime/dashboard-control.js";

const REPAIR_RECORD = "The data is kept. Reopening Relay does not help. Ask support to repair the record.";
export const REOPEN_RELAY = "Quit Relay completely, then reopen it.";

export function startupNeedsRestart(code: string | undefined): boolean {
  return code === "PROFILE_RUNTIME_START_FAILED" || code === "PROFILE_ACCOUNT_DELETION_REFUSED"
    || code === "PROFILE_STARTUP_CONVERSION_REFUSED" || code === "PROFILE_LOGOUT_INCOMPLETE";
}

export function startupProblem(code: string, message?: string): string {
  switch (code) {
    case "PROFILE_MULTIPLE_PEOPLE": {
      const count = Number.parseInt(message ?? "", 10);
      const records = Number.isSafeInteger(count) && count > 1 && message === readyPeopleSentence(count) ? String(count) : "multiple";
      return `Relay found ${records} local workspace records. Ask support to check which one to open.`;
    }
    case "PROFILE_AUTHORITY_UNAVAILABLE":
      return "The workspace is unavailable. Try reloading Relay. If it still won’t open, contact support.";
    case "PROFILE_TRANSITION_BLOCKED":
      return "Relay cannot open the workspace yet. Wait a moment, then reload.";
    case "PROFILE_SESSION_STALE":
    case "PROFILE_AUTHORITY_CHANGED":
      return "Workspace access changed. Reload Relay to reconnect.";
    case "PROFILE_RUNTIME_START_FAILED":
      return `The workspace could not start. ${REOPEN_RELAY}`;
    case "PROFILE_ACCOUNT_DELETION_REFUSED":
      return `Relay could not finish or confirm the account deletion. ${REOPEN_RELAY}`;
    default:
      return operatorFailureSentence(code);
  }
}

export function damagedRunOf(profile: PublicProfileState | undefined): string | undefined {
  return profile?.state === "error" || profile?.state === "refused" ? profile.unreadableWriteRunId : undefined;
}

export function startupFailureSentence(profile: PublicProfileState | undefined, failed: boolean, refusal: string | undefined): string | undefined {
  if ((profile === undefined && failed) || (profile?.state === "error" && profile.code === "DASHBOARD_READ_FAILED")) {
    return "Relay could not read the workspace status. Reload to check again.";
  }
  if (profile?.state === "signed-out" && !profile.logoutIncomplete) {
    return startupProblem("PROFILE_AUTHORITY_UNAVAILABLE");
  }
  const damagedRunId = damagedRunOf(profile);
  if (damagedRunId !== undefined) return `${unreadableSaveMessage("open the workspace", damagedRunId)} ${REPAIR_RECORD}`;
  if (profile?.state === "error") return startupProblem(profile.code);
  if (refusal === undefined) return undefined;
  return startupProblem(refusal, profile?.state === "refused" ? profile.message : undefined);
}
