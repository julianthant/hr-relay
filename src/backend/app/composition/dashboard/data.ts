import { serveDataSection } from "../../../runs/queries/data.js";
import type { RunDetailQueryDeps } from "../../../runs/queries/run-detail-types.js";
import type { RerunValuesResponse } from "../../../../models/dashboard/rerun-values.js";

export function composeDataQueries(deps: RunDetailQueryDeps, rerunValues: (request: unknown) => RerunValuesResponse) {
  return {
    contextData: (runId: string) => serveDataSection(deps, runId, "context-data"),
    contextAttempts: (runId: string) => serveDataSection(deps, runId, "context-attempts"),
    rerunValues,
  };
}
