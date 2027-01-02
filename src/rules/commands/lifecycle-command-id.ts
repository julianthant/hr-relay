import { canonicalJsonStringify } from "../validation/canonical-json.js";
import { CommandIdSchema, DependencyIdSchema } from "../identity/ids.js";
import { sha256Hex } from "../validation/sha256.js";

export function lifecycleCommandId(operation: string, identity: unknown) {
  const hash = sha256Hex(`hrauto:worker-lifecycle:v1\0${operation}\0${canonicalJsonStringify(identity)}`);
  return CommandIdSchema.parse(`${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`);
}

export function startupResumeCommandId(runId: string, pausedVersion: number) {
  return lifecycleCommandId("startup-resume", { runId, pausedVersion });
}

export function delegationInvocationCommandId(identity: Readonly<{ runId: string; attempt: number; nodeId: string;
  revision?: Readonly<{ previousInvocationCommandId: string; refreshCommandId: string; settlementCommandId: string }> }>) {
  const { runId, attempt, nodeId, revision } = identity;
  return revision === undefined ? lifecycleCommandId("delegation-invocation", { runId,attempt,nodeId })
    : lifecycleCommandId("delegation-invocation-revision", { runId,attempt,nodeId, previousInvocationCommandId: revision.previousInvocationCommandId,
      refreshCommandId: revision.refreshCommandId, settlementCommandId: revision.settlementCommandId });
}

export function delegationDependencyId(invocationCommandId: string, index: number) {
  return DependencyIdSchema.parse(lifecycleCommandId("delegation-dependency", { invocationCommandId, index }));
}

export function delegationChildCreateCommandId(invocationCommandId: string, index: number) {
  return lifecycleCommandId("delegation-child-create", { invocationCommandId, index });
}

type StopTreeRun = Readonly<{ envelope: Readonly<{ runId: string; parent?: Readonly<{ runId: string }> | undefined }> }>;

export function descendantPauseCommandId(rootPauseCommandId: string, runId: string) {
  return lifecycleCommandId("descendant-pause", { rootPauseCommandId, runId });
}

export function stopPauseCommandId(rootPause: (rootRunId: string) => string, run: StopTreeRun, read: (runId: string) => StopTreeRun | undefined) {
  const seen = new Set([run.envelope.runId]);
  let root = run;
  for (let parent = root.envelope.parent; parent !== undefined; parent = root.envelope.parent) {
    const next = read(parent.runId);
    if (next === undefined || seen.has(parent.runId)) throw new Error(`stop-pause-parent-unavailable: ${parent.runId}`);
    seen.add(parent.runId);
    root = next;
  }
  const rootPauseCommandId = rootPause(root.envelope.runId);
  return root === run ? rootPauseCommandId : descendantPauseCommandId(rootPauseCommandId, run.envelope.runId);
}
