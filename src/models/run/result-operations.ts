import type { OperationInputLineageSchema } from "../workflow/operation-action-identity.js";
import type { z } from "zod";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../rules/validation/sha256.js";

import { singleDelegationMember, type ChildTerminalDependencySchema, type TerminalDependencyRecord } from "./terminal-dependencies.js";
import type { RunResultRecord } from "./result-record.js";

type LineageInput = z.infer<typeof OperationInputLineageSchema>;

function retainedResult(input: LineageInput, single: ReturnType<typeof singleDelegationMember> | z.infer<typeof ChildTerminalDependencySchema>["child"]): boolean {
  const result = input.result;
  return result === undefined || (single !== undefined && result.runId === single.runId
    && result.resultDigest === single.resultDigest && result.dependencyDigest === single.dependencyDigest
    && result.definitionFingerprint === single.contractFingerprint && result.resultSchemaHash === single.resultSchemaHash);
}

function retainedIdentities(input: LineageInput, dependency: TerminalDependencyRecord): boolean {
  const lineage = dependency.state === "child-resolved" || dependency.state === "delegation-resolved"
    ? dependency.operationLineage : undefined;
  const retained = lineage?.find(entry => entry.path === input.source.path)?.inputs.flatMap(entry =>
    entry.identity === undefined ? entry.identities ?? [] : [entry.identity]) ?? [];
  return canonicalJsonStringify(input.identities) === canonicalJsonStringify(retained);
}

function retainsInput(input: LineageInput, dependency: TerminalDependencyRecord | undefined): boolean {
  if (dependency === undefined) return false;
  const single = dependency.state === "child-resolved" ? dependency.child
    : dependency.state === "delegation-resolved" ? singleDelegationMember(dependency) : undefined;
  if (dependency.state !== "resolved" && single === undefined) return false;
  if ((input.source.kind === "task-output") !== (dependency.state === "resolved")) return false;
  if (!retainedResult(input, single)) return false;
  if (input.identities !== undefined && (single === undefined || input.result === undefined || !retainedIdentities(input, dependency))) return false;
  return retainsIdentity(input, dependency);
}

function retainsIdentity(input: LineageInput, dependency: TerminalDependencyRecord): boolean {
  if (input.identity === undefined) return true;
  return "operationSources" in dependency && dependency.operationSources?.some(source =>
    source.path === input.source.path && canonicalJsonStringify(source.identity) === canonicalJsonStringify(input.identity)) === true;
}

function resultField(value: unknown, path: string): unknown {
  for (const segment of path.split(".")) value = value !== null && typeof value === "object" ? Reflect.get(value, segment) : undefined;
  return value;
}

export function refineOperations(record: RunResultRecord, context: z.RefinementCtx): void {
  if ((record.operationSources === undefined) !== (record.operationSourceDigest === undefined)
    || (record.operationSources !== undefined && record.operationSourceDigest !== sha256Hex(`hrauto:result-operation-sources:v1\0${canonicalJsonStringify(record.operationSources)}`))) {
    context.addIssue({ code: "custom", path: ["operationSourceDigest"], message: "result operation source digest mismatch" });
  }
  if ((record.operationLineage === undefined) !== (record.operationLineageDigest === undefined)
    || (record.operationLineage !== undefined && record.operationLineageDigest !== sha256Hex(`hrauto:result-operation-lineage:v1\0${canonicalJsonStringify(record.operationLineage)}`))) context.addIssue({ code: "custom", path: ["operationLineageDigest"], message: "result operation lineage digest mismatch" });
  refineLineage(record, context);
  refineSources(record, context);
}

function refineLineage(record: RunResultRecord, context: z.RefinementCtx): void {
  const lineagePaths = new Set<string>();
  for (const lineage of record.operationLineage ?? []) {
    if (lineagePaths.has(lineage.path) || new Set(lineage.inputs.map((input) => input.inputId)).size !== lineage.inputs.length) context.addIssue({ code: "custom", message: "result operation lineage paths and inputs must be unique" });
    lineagePaths.add(lineage.path);
    const output = resultField(record.result.value, lineage.path);
    if (output === undefined) context.addIssue({ code: "custom", message: "result operation lineage output field unavailable" });
    for (const input of lineage.inputs) {
      const dependency = record.dependencies.find((entry) => entry.nodeId === input.source.entryId);
      if (!retainsInput(input, dependency)) {
        context.addIssue({ code: "custom", message: "result lineage input is not retained by its exact dependency" });
      }
    }
  }
}

function refineSources(record: RunResultRecord, context: z.RefinementCtx): void {
  const sourcePaths = new Set<string>();
  for (const [index, source] of (record.operationSources ?? []).entries()) {
    const identity = source.identity;
    const dependency = record.dependencies.find((entry) => ((entry.state === "child-resolved" || entry.state === "delegation-resolved" && singleDelegationMember(entry) !== undefined)
      ? entry.operationSources?.some((retained) => (retained.identity !== undefined && canonicalJsonStringify(retained.identity) === canonicalJsonStringify(identity)))
      : entry.state === "resolved" && entry.nodeId === identity.nodeId
      && entry.checkpoint.runId === identity.runId && entry.checkpoint.attempt === identity.attempt
      && entry.checkpoint.claimGeneration === identity.claimGeneration && entry.contractFingerprint === identity.definitionFingerprint
      && entry.operationSources?.some((retained) => (retained.identity !== undefined && canonicalJsonStringify(retained.identity) === canonicalJsonStringify(identity)))));
    if (sourcePaths.has(source.path) || dependency === undefined || (identity.state !== undefined && identity.state !== "completed")) {
      context.addIssue({ code: "custom", path: ["operationSources", index], message: "result operation source does not belong to an exact resolved dependency or repeats a path" });
    }
    sourcePaths.add(source.path);
    const value = resultField(record.result.value, source.path);
    if (value === undefined) context.addIssue({ code: "custom", path: ["operationSources", index, "path"], message: "result operation source field unavailable" });
  }
}
