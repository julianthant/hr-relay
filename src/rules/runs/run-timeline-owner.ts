import { REFERENCE_FIELDS_PREFIX, REFERENCE_LOOKUP_NODE, referenceComparisonForGate } from "../../models/processing/workbooks/reference-identity.js";

type OwnerStep = Readonly<{ nodes: readonly Readonly<{ id: string }>[] }>
  | Readonly<{ members: readonly Readonly<{ nodeId?: string; additionalNodeIds?: readonly string[] }>[] }>;

export function runTimelineOwnerResolver<Step extends OwnerStep>(steps: readonly Step[] = []) {
  const byNode = new Map<string, Step | null>();
  for (const step of steps) {
    const ids = "nodes" in step ? step.nodes.map(node => node.id)
      : step.members.flatMap(member => [member.nodeId, ...member.additionalNodeIds ?? []]);
    for (const id of ids) if (id !== undefined) byNode.set(id, byNode.has(id) ? null : step);
  }

  return (id: string | undefined, useRecordedSource = false):
    | { kind: "owned"; step: Step }
    | { kind: "ambiguous" | "unowned-reference" | "undeclared" } => {
    if (id === undefined) return { kind: "undeclared" };
    const exact = byNode.get(id);
    if (exact === null) return { kind: "ambiguous" };
    if (exact !== undefined) return { kind: "owned", step: exact };

    const comparison = referenceComparisonForGate(id) ?? id;
    const source = comparison.startsWith(REFERENCE_FIELDS_PREFIX) ? comparison.slice(REFERENCE_FIELDS_PREFIX.length) : undefined;
    if (source === undefined && id !== REFERENCE_LOOKUP_NODE) return { kind: "undeclared" };
    if (!useRecordedSource) return { kind: "unowned-reference" };
    const owner = source === undefined || source === "start" || source === REFERENCE_LOOKUP_NODE ? steps[0] : byNode.get(source);
    if (owner === null) return { kind: "ambiguous" };
    return owner === undefined ? { kind: "unowned-reference" } : { kind: "owned", step: owner };
  };
}
