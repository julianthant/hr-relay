import type { DelegationManifest } from "../../../rules/workflow/dependencies.js";
import type { AuthorityRepositories } from "./authority-repositories.js";
import { DelegationInvocationRequestSchema } from "./delegation-contracts.js";

type InvocationCommand = ReturnType<AuthorityRepositories["lifecycleJournal"]["listDelegationInvocations"]>[number];

export function retainedDelegationManifestsFrom(repositories: AuthorityRepositories, parentRunId: string, commands: readonly InvocationCommand[]) {
  const manifests = repositories.delegationManifests.listByParentRun(parentRunId);
  const invocations = commands.map(command => ({ command, request: DelegationInvocationRequestSchema.parse(command.request) }));
  const dependencies = repositories.dependencies.listByParentRun(parentRunId);
  const invoked = new Set(invocations.map(({ request }) => request.manifestId));
  if (manifests.some(manifest => !invoked.has(manifest.manifestId))) throw new Error("delegation-invocation-authority-unavailable");
  const members = new Map(manifests.map(manifest => [manifest.manifestId, new Set(manifest.children.map(child => child.dependencyId))]));
  if (invocations.length !== manifests.length || dependencies.length !== manifests.reduce((count, manifest) => count + manifest.children.length, 0)
    || invocations.some(({ request }) => !members.has(request.manifestId))
    || dependencies.some(dependency => members.get(dependency.manifestId)?.has(dependency.dependencyId) !== true)) throw new Error("delegation-group-incomplete");
  return { manifests, invocations };
}

type Invocation = ReturnType<typeof retainedDelegationManifestsFrom>["invocations"][number];
type Candidate = { manifest: DelegationManifest; command: InvocationCommand };

function revisionHead(entries: readonly Candidate[]): Candidate {
  const referenced = new Set(entries.flatMap(({ manifest }) => manifest.revision === undefined ? [] : [manifest.revision.previousManifestId]));
  const heads = entries.filter(({ manifest }) => !referenced.has(manifest.manifestId));
  const head = heads[0];
  if (heads.length !== 1 || head === undefined) throw new Error("delegation-revision-chain-unavailable");
  const visited = new Set<string>(), byId = new Map(entries.map(({ manifest }) => [String(manifest.manifestId), manifest]));
  let current: DelegationManifest | undefined = head.manifest;
  while (current !== undefined) {
    if (visited.has(current.manifestId)) throw new Error("delegation-revision-cycle");
    visited.add(current.manifestId);
    if (current.revision === undefined) break;
    const previousId: string = current.revision.previousManifestId;
    current = byId.get(previousId);
    if (current === undefined) throw new Error("delegation-revision-predecessor-unavailable");
  }
  if (visited.size !== entries.length) throw new Error("delegation-revision-chain-unavailable");
  return head;
}

function revisionHeads(repositories: AuthorityRepositories, manifests: readonly DelegationManifest[], byManifest: ReadonlyMap<string, Invocation>, throughVersion: number) {
  const groups = new Map<string, Candidate[]>();
  for (const manifest of manifests) {
    const invocation = byManifest.get(manifest.manifestId);
    const audit = invocation === undefined ? undefined : repositories.lifecycleJournal.findAuditByCommand(invocation.command.commandId);
    if (invocation === undefined || audit === undefined || !("kind" in audit) || audit.kind !== "run-lifecycle" || audit.result.kind !== "run") throw new Error("delegation-invocation-authority-unavailable");
    if (audit.result.appliedVersion <= throughVersion) {
      const nodeId = invocation.request.nodeId, entries = groups.get(nodeId) ?? [];
      entries.push({ manifest, command: invocation.command });
      groups.set(nodeId, entries);
    }
  }
  return new Map([...groups].map(([nodeId, entries]) => [nodeId, revisionHead(entries)] as const));
}

export function readCurrentDelegationManifests(repositories: AuthorityRepositories, parentRunId: string, throughVersion = Number.POSITIVE_INFINITY) {
  const commands = repositories.lifecycleJournal.listCheckedDelegationInvocations(parentRunId);
  const { manifests, invocations } = retainedDelegationManifestsFrom(repositories, parentRunId, commands);
  const byManifest = new Map<string, Invocation>(invocations.map(invocation => [invocation.request.manifestId, invocation]));
  const heads = revisionHeads(repositories, manifests, byManifest, throughVersion);
  const byCommand = new Map<string, InvocationCommand>(commands.map(command => [command.commandId, command]));
  return { parentRunId, commands, heads, byManifest, byCommand };
}

export function invocationJournalForObservation(journal: AuthorityRepositories["lifecycleJournal"], batch: ReturnType<typeof readCurrentDelegationManifests>): AuthorityRepositories["lifecycleJournal"] {
  return { ...journal,
    listDelegationInvocations: parentRunId => parentRunId === batch.parentRunId ? batch.commands : journal.listDelegationInvocations(parentRunId),
    listCheckedDelegationInvocations: parentRunId => parentRunId === batch.parentRunId ? batch.commands : journal.listCheckedDelegationInvocations(parentRunId),
    findDelegationInvocation: manifestId => batch.byManifest.get(manifestId)?.command ?? journal.findDelegationInvocation(manifestId),
    getCommand: commandId => batch.byCommand.get(commandId) ?? journal.getCommand(commandId),
  };
}
