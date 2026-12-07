import type { AuthorityRepositories } from "../authority-repositories.js";
import {
  authenticateCancellationSource, authenticateDelegationDependency, authenticateDelegationGroup, currentDelegationManifests, delegationEdgeForChild,
  lifecycleChildEdge, readDelegationCancellation, readDelegationEvidence, readDelegationReadiness, readDelegationWait, readDelegationWaitState,
  readQueueParents, retainedDelegationManifests,
} from "../delegation-authority.js";
import { prepareDelegationRetry } from "../delegation-retry-authority.js";
import { assertDelegationReplacement, childTerminalSettlement } from "../delegation-retry-lineage.js";
import { admitDelegationRefresh, settleDelegationRefresh } from "../delegation-refresh.js";
import { AuthenticatedRunContinuation, continuationDelegationGroups } from "../run-continuation-delegation.js";
import type { AuthorityDelegationOperations } from "./connection.js";

type Authority = () => AuthorityRepositories;

function bind<Rest extends unknown[], Result>(authority: Authority, read: (repositories: AuthorityRepositories, ...rest: Rest) => Result) {
  return (...rest: Rest): Result => read(authority(), ...rest);
}

/** Binds the delegation authenticators to the coordinator's repositories, read on each call because they are built after the connection. */
export function bindDelegationOperations(authority: Authority): AuthorityDelegationOperations {
  // Typed before freezing so each arrow takes its parameter types from the contract.
  const operations: AuthorityDelegationOperations = {
    admitDelegationRefresh: bind(authority, admitDelegationRefresh),
    assertDelegationReplacement: bind(authority, assertDelegationReplacement),
    authenticateCancellationSource: bind(authority, authenticateCancellationSource),
    authenticateDelegationDependency: bind(authority, authenticateDelegationDependency),
    authenticateDelegationGroup: bind(authority, authenticateDelegationGroup),
    continuationDelegationGroups: bind(authority, continuationDelegationGroups),
    currentDelegationManifests: bind(authority, currentDelegationManifests),
    delegationEdgeForChild: bind(authority, delegationEdgeForChild),
    lifecycleChildEdge: bind(authority, lifecycleChildEdge),
    prepareDelegationRetry: bind(authority, prepareDelegationRetry),
    readDelegationCancellation: bind(authority, readDelegationCancellation),
    readDelegationEvidence: bind(authority, readDelegationEvidence),
    readDelegationReadiness: bind(authority, readDelegationReadiness),
    readDelegationWait: bind(authority, readDelegationWait),
    readDelegationWaitState: bind(authority, readDelegationWaitState),
    readQueueParents: bind(authority, readQueueParents),
    retainedDelegationManifests: bind(authority, retainedDelegationManifests),
    settleDelegationRefresh: bind(authority, settleDelegationRefresh),
    childTerminalSettlement: (child) => childTerminalSettlement(child, authority()),
    continuedDelegation: (envelope, nodeId, edgeId) => AuthenticatedRunContinuation.authenticate(authority(), envelope).delegation(nodeId, edgeId),
    getRun: (runId) => authority().runs.get(runId),
    getCommand: (commandId) => authority().commands.get(commandId),
    parentRunManifests: (runId) => authority().delegationManifests.listByParentRun(runId),
    authenticateDependencyGroup: (manifest) => authority().dependencies.authenticateGroup(manifest),
    lifecycleJournal: Object.freeze({
      findAuditByCommand: (commandId: string) => authority().lifecycleJournal.findAuditByCommand(commandId),
      getCommand: (commandId: string) => authority().lifecycleJournal.getCommand(commandId),
      insertAudit: (input: unknown) => authority().lifecycleJournal.insertAudit(input),
      insertCommand: (input: unknown) => authority().lifecycleJournal.insertCommand(input),
    }),
    isOwnAuthority: (repositories) => repositories === authority(),
  };
  return Object.freeze(operations);
}
