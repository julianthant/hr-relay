import type { PreflightReadinessWire, PreflightSelection } from "../../../../models/preflight/preflight-contract.js";
import { buildPreflightReport, requiredPreflightChecks } from "../../../../models/preflight/preflight.js";
import type { Fingerprint } from "../../../../rules/identity/ids.js";
import type { IdFactory } from "../../../../rules/identity/identifiers.js";
import type { Clock } from "../../../../rules/time/clock.js";
import { workflowPreflightScope } from "../../../runs/start/preflight-scope.js";
import { selectActiveRunSettings } from "../../../runs/settings/run-settings.js";
import { readBootSettings } from "../../../runtime/settings/settings-runtime.js";
import type { AuthorityDatabase } from "../../../storage/sqlite/authority-database.js";
import { resolveConfigWithProvenance } from "../../config/resolve.js";
import { SERVER_REGISTRY } from "../../registries/workflow-registry.js";

export function composeSeededPreflight(input: {
  database: AuthorityDatabase; clock: Clock; ids: IdFactory; stateRoot: string; artifactRoot: string; setHash: Fingerprint;
}) {
  const { database, clock, ids, stateRoot, artifactRoot, setHash } = input;
  const { authority } = database;
  const snapshot = authority.runtimeConfig.get() === undefined ? undefined : selectActiveRunSettings(authority);
  const identity = {
    configSnapshotId: snapshot?.configSnapshotId ?? ids.uuid(),
    configFingerprint: snapshot?.fingerprint
      ?? resolveConfigWithProvenance(readBootSettings(authority).settings, { primaryDisplay: null }, clock, { stateRoot, artifactRoot }).fingerprint,
  };
  const requestedCapabilities: ReturnType<typeof workflowPreflightScope>["requestedCapabilities"] = ["dashboard.serve"];
  const dashboardScope = { ...identity, descriptorFingerprint: setHash, requestedCapabilities };
  const signIn = "Sign in to an installed Relay profile to check readiness and start a run.";
  const report = (scope: Pick<typeof dashboardScope, "configFingerprint" | "descriptorFingerprint"> &
    Pick<ReturnType<typeof workflowPreflightScope>, "requestedCapabilities">) => buildPreflightReport({
      ...scope, clock,
      observations: requiredPreflightChecks(scope.requestedCapabilities).map(check => ({
        check, state: "unhealthy", summary: signIn, impact: "Execution prerequisites are unverified in the seeded dashboard.",
      })),
    });
  return {
    dashboard: () => report(dashboardScope),
    read(selection?: PreflightSelection): PreflightReadinessWire {
      if (selection === undefined) return { state: "present", report: report(dashboardScope) };
      const descriptor = SERVER_REGISTRY[selection.workflowId]?.descriptor;
      if (descriptor === undefined) return { state: "unavailable", code: "PREFLIGHT_READ_FAILED", reason: "Preflight workflow is not registered." };
      const scope = workflowPreflightScope(descriptor, {
        ...identity, ...(selection.requestedInstance === undefined ? {} : { resolvedInstance: selection.requestedInstance }),
      });
      return { state: "present", report: report(scope) };
    },
  };
}
