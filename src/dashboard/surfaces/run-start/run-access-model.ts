import type { SettingsQueries } from "../../client/queries/settings-queries.js";
import { readWithDeadline } from "../../client/read-deadline.js";
import { runCheckFix } from "../settings/preflight/preflight-remedy-model.js";
import type { RunCheckRow, RunChecksState } from "./run-checks-model.js";

const SSO = "secrets.ucpath-sso";
const DUO = "browser.duo-key";

function setupRow(row: RunCheckRow, missing: "username" | "password" | "duo" | undefined): RunCheckRow {
  const { check, title, verdict } = row;
  if (missing === undefined) return { check, title, verdict, description: row.description };
  const fix = runCheckFix(check, missing);
  if (fix === null) throw new Error("Missing Account destination");
  return { ...row, fix, setup: true };
}

export async function resolveRunAccess(
  state: RunChecksState,
  client: Pick<SettingsQueries, "editableSettings">,
  duoNotSetUp: boolean | undefined,
  signal: AbortSignal,
): Promise<RunChecksState> {
  if (state.state !== "ready" || duoNotSetUp === undefined) return state;
  let missing: "username" | "password" | undefined;
  if (state.rows.some(row => row.check === SSO && row.verdict === "fail")) {
    const settings = await readWithDeadline(abort => client.editableSettings({ signal: abort }), "PREFLIGHT_SETTINGS_UNAVAILABLE", undefined, signal);
    if (settings.runtimeStatus.state !== "current" || settings.protectedSettings.state !== "available") {
      return { state: "unavailable", message: "Relay couldn’t verify UCSD sign-in settings. Check again." };
    }
    const { ucpathUserId, ucpathPassword } = settings.protectedSettings.readback.entries;
    if (!ucpathUserId.present) missing = "username";
    else if (!ucpathPassword.present) missing = "password";
  }
  const rows = state.rows.map(row => {
    if (row.verdict !== "fail") return row;
    if (row.check === SSO) return setupRow(row, missing);
    if (row.check === DUO) return setupRow(row, duoNotSetUp ? "duo" : undefined);
    return row;
  });
  return { state: "ready", rows };
}

export function firstRunSetup(state: RunChecksState): RunCheckRow | undefined {
  if (state.state !== "ready") return;
  return state.rows.find(row => row.setup && row.check === SSO) ?? state.rows.find(row => row.setup);
}
