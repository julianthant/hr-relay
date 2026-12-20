import type { PreflightReadinessWire, PreflightSelection } from "../../../../models/preflight/preflight-contract.js";
import { SERVER_REGISTRY } from "../../registries/workflow-registry.js";

export function composeSeededPreflight() {
  const reason = "This sample dashboard is read-only. Open an installed Relay profile to check readiness and start a run.";
  return {
    read(selection?: PreflightSelection): PreflightReadinessWire {
      if (selection !== undefined && SERVER_REGISTRY[selection.workflowId]?.descriptor === undefined) {
        return { state: "unavailable", code: "PREFLIGHT_READ_FAILED", reason: "Preflight workflow is not registered." };
      }
      return { state: "unavailable", code: "PREFLIGHT_SAMPLE_READ_ONLY", reason };
    },
  };
}
