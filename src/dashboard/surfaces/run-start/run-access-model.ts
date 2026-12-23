import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import type { LaunchSettingsWire } from "../../../models/dashboard/settings-editor.js";
import type { SettingsQueries } from "../../client/queries/settings-queries.js";
import { DashboardClientError } from "../../client/errors.js";
import { BOUNDED_READ_BUDGET_MS, readWithDeadline } from "../../client/read-deadline.js";
import { runCheckFix } from "../settings/preflight/preflight-remedy-model.js";
import type { DuoKeysPort } from "../settings/account/duo-key-change-model.js";
import type { RunCheckRow, RunChecksState } from "./run-checks-model.js";

const SSO = "secrets.ucpath-sso";
const DUO = "browser.duo-key";

export const UNIVERSITY_CHECK_DESCRIPTIONS: Readonly<Record<string, string>> = Object.freeze({
  [SSO]: "Relay could not verify UCSD sign-in.",
  [DUO]: "Relay could not verify the Duo security key.",
});

const MISSING_DESCRIPTION = {
  username: "This workflow needs your UCSD username.",
  password: "This workflow needs your UCSD password.",
  duo: ERROR_CATALOG.DUO_READY_CREDENTIAL_REQUIRED.text,
};

function setupRow(row: RunCheckRow, missing: keyof typeof MISSING_DESCRIPTION): RunCheckRow {
  const fix = runCheckFix(row.check, missing);
  if (fix === null) throw new Error("Missing Account destination");
  return { check: row.check, title: row.title, verdict: row.verdict, description: MISSING_DESCRIPTION[missing], fix, setup: true };
}

type UnavailableAccess = Extract<RunChecksState, { state: "unavailable" }>;

async function readAccess(client: Pick<SettingsQueries, "launchSettings">, signal: AbortSignal): Promise<LaunchSettingsWire | UnavailableAccess> {
  try {
    return await readWithDeadline(abort => client.launchSettings({ retry: true, signal: abort }), "PREFLIGHT_SETTINGS_UNAVAILABLE", BOUNDED_READ_BUDGET_MS, signal);
  } catch (error) {
    if (!(error instanceof DashboardClientError)) throw error;
    return { state: "unavailable", message: "Relay could not check UCSD or Duo settings." };
  }
}

export async function resolveRunAccess(
  state: RunChecksState,
  client: Pick<SettingsQueries, "launchSettings">,
  signal: AbortSignal,
): Promise<RunChecksState> {
  if (state.state !== "ready") return state;
  if (!state.rows.some(row => row.check === SSO && row.verdict === "fail")) return state;
  const settings = await readAccess(client, signal);
  if ("state" in settings) return settings;
  if (settings.runtimeStatus.state !== "current" || settings.protectedSettings.state !== "available") {
    return { state: "unavailable", message: "Relay could not verify UCSD sign-in settings. Check again." };
  }
  const entries = settings.protectedSettings.entries;
  const usernamePresent = entries.some(entry => entry.name === "ucpathUserId" && entry.present);
  const passwordPresent = entries.some(entry => entry.name === "ucpathPassword" && entry.present);
  if (usernamePresent && passwordPresent) return state;
  const field = usernamePresent ? "password" : "username";
  return { state: "ready", rows: state.rows.map(row =>
    row.verdict === "fail" && row.check === SSO ? setupRow(row, field) : row) };
}

export async function resolveDuoAccess(state: RunChecksState, duoKeys: Pick<DuoKeysPort, "read"> | undefined, signal: AbortSignal): Promise<RunChecksState> {
  if (duoKeys === undefined || state.state !== "ready" || !state.rows.some(row => row.check === DUO && row.verdict === "fail")) return state;
  try {
    const snapshot = await readWithDeadline(abort => duoKeys.read(abort), "DUO_CREDENTIAL_UNAVAILABLE", undefined, signal);
    return withDuoSetup(state, !signal.aborted, snapshot.keys.length === 0);
  } catch {
    return state;
  }
}

export function withDuoSetup(state: RunChecksState, eligible: boolean, duoNotSetUp: boolean | undefined): RunChecksState {
  if (!eligible || duoNotSetUp !== true || state.state !== "ready") return state;
  return { state: "ready", rows: state.rows.map(row =>
    row.verdict === "fail" && row.check === DUO ? setupRow(row, "duo") : row) };
}

export function firstRunSetup(state: RunChecksState): RunCheckRow | undefined {
  if (state.state !== "ready") return;
  return state.rows.find(row => row.setup && row.check === SSO) ?? state.rows.find(row => row.setup);
}
