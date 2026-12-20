import type { PreflightReadinessWire, PreflightSelection } from "../../../../models/preflight/preflight-contract.js";
import { buildPreflightReport, requiredPreflightChecks } from "../../../../models/preflight/preflight.js";
import type { Fingerprint } from "../../../../rules/identity/ids.js";
import type { IdFactory } from "../../../../rules/identity/identifiers.js";
import type { Clock } from "../../../../rules/time/clock.js";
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
  const requestedCapabilities = ["dashboard.serve"] as const;
  const dashboardScope = { ...identity, descriptorFingerprint: setHash, requestedCapabilities };
  const reason = "This sample dashboard is read-only. Open an installed Relay profile to check readiness and start a run.";
  return {
    dashboard: () => buildPreflightReport({
      ...dashboardScope, clock,
      observations: requiredPreflightChecks(requestedCapabilities).map(check => ({
        check, state: "unhealthy", summary: reason, impact: "Execution prerequisites are unverified in the seeded dashboard.",
      })),
    }),
    read(selection?: PreflightSelection): PreflightReadinessWire {
      if (selection !== undefined && SERVER_REGISTRY[selection.workflowId]?.descriptor === undefined) {
        return { state: "unavailable", code: "PREFLIGHT_READ_FAILED", reason: "Preflight workflow is not registered." };
      }
      return { state: "unavailable", code: "PREFLIGHT_SAMPLE_READ_ONLY", reason };
    },
  };
}
