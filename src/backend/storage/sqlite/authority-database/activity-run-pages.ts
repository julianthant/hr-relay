import { isQueueTopLevel } from "../../../../models/dashboard/queue-parent.js";
import type { RunRecord } from "../../../../models/run/record.js";
import type { DelegationManifest } from "../../../../rules/workflow/dependencies.js";
import { namedRead } from "../authority-errors.js";
import type { AuthorityRepositories } from "../authority-repositories.js";

type ActivityPageRow = { run: RunRecord; localDay: string };

export type ActivityPage = Readonly<{ workflow: string; limit: number; after?: readonly [string, string]; dailyGroup?: { workflow: string | null; edges: string } }>;

export type ActivityPageSources = Readonly<{
  state: { runPage: boolean };
  authorityReadSnapshot<T>(read: () => T): T;
  validateSources(): void;
  readRun: AuthorityRepositories["runs"]["get"];
  readParents: AuthorityRepositories["dependencies"]["parents"];
  retainedManifests(runId: string): readonly DelegationManifest[];
  waitState(run: RunRecord): ReturnType<AuthorityRepositories["dependencies"]["waitState"]>;
  readPage(from: string, to: string, page?: ActivityPage): ActivityPageRow[];
}>;

function admitsActivityChild(manifest: DelegationManifest, { runId, itemId }: RunRecord["envelope"]): boolean {
  return manifest.children.some(child => child.childRunId === runId && child.childItemId === itemId);
}

function unresolvedActivityParents(
  connection: Pick<ActivityPageSources, "readRun" | "retainedManifests">,
  runs: ActivityPageRow[], daily: boolean,
) {
  const bindings = new Map<string, { traceId: string; manifests: readonly DelegationManifest[] }>();
  return runs.flatMap(({ run: { envelope } }) => namedRead(daily, envelope.runId, envelope.workflow, () => {
    const parent = envelope.parent;
    if (parent === undefined) return [];
    let binding = bindings.get(parent.runId);
    if (binding === undefined) {
      const owner = namedRead(daily, parent.runId, undefined, () => connection.readRun(parent.runId));
      if (owner === undefined) throw new Error("activity-run-parent-unavailable");
      binding = { traceId: owner.envelope.traceId, manifests: namedRead(daily, parent.runId, owner.envelope.workflow, () => connection.retainedManifests(parent.runId)) };
      bindings.set(parent.runId, binding);
    }
    if (binding.traceId !== parent.tracePrefix) throw new Error("activity-run-parent-trace-mismatch");
    const edge = binding.manifests.filter(manifest => manifest.edgeId === parent.edgeId);
    const admitted = edge.some(manifest => admitsActivityChild(manifest, envelope));
    return admitted && edge.every(manifest => manifest.policy.visibility !== "linked") ? [] : [envelope];
  }));
}

export function readActivityRuns(
  connection: ActivityPageSources,
  from: string, to: string, page?: ActivityPage,
) {
  return connection.authorityReadSnapshot(() => {
    connection.validateSources();
    const prior = connection.state.runPage;
    connection.state.runPage = page !== undefined;
    try {
      const runs = connection.readPage(from, to, page);
      const unresolved = unresolvedActivityParents(connection, runs, page?.dailyGroup !== undefined);
      const parents = connection.readParents(unresolved);
      for (const { runId, workflow } of unresolved) if (!parents.has(runId)) namedRead(page?.dailyGroup !== undefined, runId, workflow, () => {
        throw new Error("activity-run-parent-unavailable");
      });
      return runs.map(({ run, localDay }) => {
        const parent = parents.get(run.envelope.runId);
        const topLevel = run.envelope.parent === undefined || (parent !== undefined && isQueueTopLevel({ parent }));
        const delegationWait = run.lifecycle.state === "queued" && topLevel ? connection.waitState(run) : null;
        return { run, localDay, topLevel, delegationWait };
      });
    } finally { connection.state.runPage = prior; }
  });
}
