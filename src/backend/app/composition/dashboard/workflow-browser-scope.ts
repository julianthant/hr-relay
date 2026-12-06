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

function workflowSystems(resolve: Resolve, workflowId: string, systems = new Set<string>(), seen = new Set<string>()): Set<string> {
  const descriptor = resolve(workflowId);
  if (descriptor === undefined || seen.has(workflowId)) return systems;
  seen.add(workflowId);
  for (const system of workflowProjections(descriptor).systems) systems.add(system);
  for (const node of descriptorRuntimeNodes(descriptor)) if (node.kind === "child-run") workflowSystems(resolve, node.target.id, systems, seen);
  return systems;
}

export function createBrowserControlAdmissions() {
  const open = new Map<string, number>();
  return Object.freeze({
    admitted: (workerId: string): boolean => open.has(workerId),
    async during<Result>(workerId: string, work: () => Promise<Result>): Promise<Result> {
      open.set(workerId, (open.get(workerId) ?? 0) + 1);
      try { return await work(); }
      finally {
        const left = (open.get(workerId) ?? 1) - 1;
        if (left === 0) open.delete(workerId); else open.set(workerId, left);
      }
    },
  });
}

export function authorizeWorkflowBrowser(input: Readonly<{
  snapshot(): readonly WorkerMemberView[];
  controlAdmitted(workerId: WorkerId): boolean;
  database: Pick<AuthorityDatabase, "authority"> & Readonly<{ dashboard: Pick<AuthorityDatabase["dashboard"], "readApplicationActivity"> }>;
  resolve: Resolve;
}>) {
  return (workerId: WorkerId, system: BrowserSystemId | undefined): Readonly<{ config: Config; identity: string }> => {
    const view = input.snapshot().find(candidate => candidate.member.workerId === workerId && candidate.state === "running");
    if (view === undefined) throw new Error("Shared browser peer is not a running worker");
    if (system !== undefined && !workflowSystems(input.resolve, view.member.workflowId).has(system)) throw new Error("Shared browser system is outside the worker's workflow");
    const claims = input.database.dashboard.readApplicationActivity("non-terminal-runs").flatMap(run => {
      const claim = runClaim(run);
      return claim?.workerId === workerId ? [{ run, key: `${run.envelope.runId}:${String(claim.claimGeneration)}:${run.envelope.configFingerprint}` }] : [];
    }).sort((left, right) => left.key < right.key ? -1 : 1);
    const claimed = claims[0];
    if (claimed === undefined) {
      if (!input.controlAdmitted(workerId)) throw new Error("Shared browser worker holds no claim and no admitted control");
      return { config: activeSettingsConfig(input.database.authority), identity: "control" };
    }
    const snapshot = ConfigSnapshotRecordSchema.parse(selectRunSettings(input.database.authority, claimed.run.envelope));
    if (sha256Hex(canonicalJsonStringify(snapshot.config)) !== snapshot.fingerprint) throw new Error("Shared browser run settings are unavailable");
    return { config: StoredConfigSchema.parse(snapshot.config), identity: claims.map(claim => claim.key).join("|") };
  };
}
