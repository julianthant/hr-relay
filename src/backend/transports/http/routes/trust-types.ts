import type { RunDetailQueryDeps } from "../../../runs/queries/run-detail.js";
import type { DiagnosticBundleQueryDeps } from "../../../runs/queries/diagnostic-bundle.js";
import type { ArtifactBytesQueryDeps } from "../../../runs/queries/artifact-bytes.js";

export interface TrustRouteDeps {
  readonly runDetail: RunDetailQueryDeps;
  readonly explainReleaseLookup?: (runId: string) => import("../../../runs/explain/explain-run.js").ExplainRunView;
  readonly diagnosticBundles?: DiagnosticBundleQueryDeps & ArtifactBytesQueryDeps;
}
