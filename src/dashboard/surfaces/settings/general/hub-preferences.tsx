import { useContext } from "react";
import { DashboardAccessContext } from "../../../state/client-context-model.js";
import { Banner, BodySection, FormGroup, ResultRow, Switch } from "../../../ds/ui.js";
import { usePersonPreferences } from "../../../lib/person-preferences.js";
import { ChatGptAccountSettings } from "./chatgpt-account.js";

export function AssistantSettings() {
  const { value, state, change, readOnlyReason } = usePersonPreferences();
  const pageReadOnly = useContext(DashboardAccessContext) !== "installed";
  return <BodySection title="Assistant"><FormGroup label="Assistant">
    <ChatGptAccountSettings grouped />
    <div data-settings-path="assistant.fullAccess" className="settings-compact-row">
      {state === "ready" ? <Switch name="preferences.assistantFullAccess" label="Full access" checked={value.assistantFullAccess} disabled={pageReadOnly || readOnlyReason !== undefined}
        onCheckedChange={enabled => { void change?.({ "preferences.assistantFullAccess": { set: enabled } }); }} />
        : <ResultRow label="Full access" value={state === "saving" ? <span role="status">{value.assistantFullAccess ? "Turning on…" : "Turning off…"}</span>
          : state === "loading" ? "Loading…" : "Unavailable"} />}
    </div>
    {!pageReadOnly && readOnlyReason && <Banner tone="info" title={readOnlyReason} />}
  </FormGroup></BodySection>;
}
