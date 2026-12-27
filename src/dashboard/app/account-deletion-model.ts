import { operatorFailureSentence } from "../../models/failures/error-catalog.js";
import { unreadableSaveMessage } from "../../models/runtime/dashboard-control.js";
import type { AccountDeletionControl, DeleteAccountPresentation } from "../surfaces/settings/general/delete-account-model.js";
import type { DashboardSession } from "./dashboard-session-model.js";
import { REOPEN_RELAY, startupNeedsRestart, startupProblem } from "./startup/startup-gate.js";

type PublicProfile = DashboardSession["publicProfile"];

function deletionPresentation({ accountDeletion, deleteAccount }: PublicProfile, onErased: () => void): DeleteAccountPresentation {
  if (accountDeletion.state === "idle") return { state: "ready", onConfirm: () => { void deleteAccount(onErased); } };
  if (accountDeletion.state === "deleting") return { state: "deleting" };
  if (accountDeletion.recorded === true) return { state: accountDeletion.state, message: `Relay will try to finish erasing data when it next starts. ${REOPEN_RELAY}` };
  if (accountDeletion.recorded === "unknown") return { state: accountDeletion.state, message: startupProblem("PROFILE_ACCOUNT_DELETION_REFUSED") };
  if (accountDeletion.state === "refused" && accountDeletion.unreadableWriteRunId !== undefined) {
    return { state: "refused", message: unreadableSaveMessage("erase Relay data", accountDeletion.unreadableWriteRunId) };
  }
  const restart = accountDeletion.state === "refused" ? startupNeedsRestart(accountDeletion.code) : accountDeletion.reason === "incomplete";
  const complete = restart || accountDeletion.state === "refused" && accountDeletion.code === "PROFILE_DELETION_SAVE_UNRESOLVED";
  const message = accountDeletion.state === "refused"
    ? accountDeletion.code === "PROFILE_ACCOUNT_DELETION_REFUSED" ? `Relay data was not erased. ${REOPEN_RELAY}` : operatorFailureSentence(accountDeletion.code)
    : accountDeletion.reason === "pending" ? "Data erasure is still pending."
      : accountDeletion.reason === "incomplete" ? `Workspace closure is incomplete. ${REOPEN_RELAY}`
        : "Relay could not confirm data erasure.";
  return { state: accountDeletion.state, message: complete ? message : `${message} Reload Relay to check the workspace.` };
}

export function accountDeletionControl({ active, publicProfile }: DashboardSession, onErased: () => void): AccountDeletionControl | undefined {
  return active === undefined ? undefined : { owner: `${active.profileId}:${active.epoch}`, presentation: deletionPresentation(publicProfile, onErased) };
}
