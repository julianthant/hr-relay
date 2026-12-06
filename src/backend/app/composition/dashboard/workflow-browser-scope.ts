import type { Config } from "../../../../models/config/schema.js";
import { ConfigSnapshotRecordSchema, StoredConfigSchema } from "../../../../models/config/snapshot.js";
import { runClaim } from "../../../../models/run/record.js";
import type { BrowserSystemId, WorkerId } from "../../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../../rules/validation/sha256.js";
import { descriptorRuntimeNodes, workflowProjections, type AnyWorkflowDescriptor } from "../../../../workflow-kit/workflow.js";
import { selectRunSettings } from "../../../runs/settings/run-settings.js";
import { activeSettingsConfig } from "../../../runtime/settings/settings-runtime.js";
import type { WorkerMemberView } from "../../../runtime/workers/worker-pool.js";
import type { AuthorityDatabase } from "../../../storage/sqlite/authority-database.js";

type Resolve = (workflowId: string) => AnyWorkflowDescriptor | undefined;

/** The systems a workflow and its delegated children open, the set the worker's execution registry admits. */
function workflowSystems(resolve: Resolve, workflowId: string, systems = new Set<BrowserSystemId>(), seen = new Set<string>()): Set<BrowserSystemId> {
  const descriptor = resolve(workflowId);
  if (descriptor === undefined || seen.has(workflowId)) return systems;
  seen.add(workflowId);
  for (const system of workflowProjections(descriptor).systems) systems.add(system);
  for (const node of descriptorRuntimeNodes(descriptor)) if (node.kind === "child-run") workflowSystems(resolve, node.target.id, systems, seen);
  return systems;
}

/**
 * Server-owned scope for a worker's shared-browser tab: the worker must be a live pool member whose workflow opens the system.
 * The tab launches with the claimed run's retained settings, or the active settings for a control operation without a claim.
 */
export function authorizeWorkflowBrowser(input: Readonly<{
  snapshot(): readonly WorkerMemberView[];
  database: Pick<AuthorityDatabase, "authority" | "readApplicationActivity">;
  resolve: Resolve;
}>) {
  return (workerId: WorkerId, system: BrowserSystemId): Config => {
    const view = input.snapshot().find(candidate => candidate.member.workerId === workerId && candidate.state !== "exited");
    if (view === undefined) throw new Error("Shared browser peer is not a live worker");
    if (!workflowSystems(input.resolve, view.member.workflowId).has(system)) throw new Error("Shared browser system is outside the worker's workflow");
    const run = input.database.readApplicationActivity("non-terminal-runs").find(candidate => runClaim(candidate)?.workerId === workerId);
    if (run === undefined) return activeSettingsConfig(input.database.authority);
    // Retained snapshots are immutable, so the claim and its settings need no shared read.
    const snapshot = ConfigSnapshotRecordSchema.parse(selectRunSettings(input.database.authority, run.envelope));
    if (sha256Hex(canonicalJsonStringify(snapshot.config)) !== snapshot.fingerprint) throw new Error("Shared browser run settings are unavailable");
    return StoredConfigSchema.parse(snapshot.config);
  };
}
