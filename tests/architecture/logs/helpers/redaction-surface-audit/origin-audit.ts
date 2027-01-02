import { EGRESS_DECISION_LEAVES } from "../assistant-tool-egress.js";
import { isWaivedRedactedName } from "./redacted-name-audit.js";
import { surfaceLeaves, type SurfaceLeaf } from "./schema-leaves.js";
import type { LeafOrigin, RedactionSurface, SurfaceEgress, SurfaceLeafOrigin } from "./surface-contract.js";

const ORIGIN_RULE_BY_EGRESS: Readonly<
  Record<SurfaceEgress, Readonly<Record<LeafOrigin, "permitted" | "exception" | "refused">>>
> = Object.freeze({
  "operator-loopback": {
    "repository-authored": "permitted",
    "operator-authored": "permitted",
    "declared-redacted": "permitted",
    "local-filesystem-name": "permitted",
    "captured-hr-value": "permitted",
    "protected-value": "permitted",
    "external-text": "permitted",
  },
  "durable-authority": {
    "repository-authored": "permitted",
    "operator-authored": "exception",
    "declared-redacted": "permitted",
    "local-filesystem-name": "permitted",
    "captured-hr-value": "permitted",
    "protected-value": "exception",
    "external-text": "exception",
  },
  "durable-file": {
    "repository-authored": "permitted",
    "operator-authored": "permitted",
    "declared-redacted": "permitted",
    "local-filesystem-name": "permitted",
    "captured-hr-value": "exception",
    "protected-value": "exception",
    "external-text": "refused",
  },
  "process-egress": {
    "repository-authored": "permitted",
    "operator-authored": "refused",
    "declared-redacted": "permitted",
    "local-filesystem-name": "refused",
    "captured-hr-value": "refused",
    "protected-value": "refused",
    "external-text": "refused",
  },
  "os-notification": {
    "repository-authored": "permitted",
    "operator-authored": "refused",
    "declared-redacted": "refused",
    "local-filesystem-name": "refused",
    "captured-hr-value": "refused",
    "protected-value": "refused",
    "external-text": "refused",
  },
});

function originRule(
  egress: SurfaceEgress,
  origin: LeafOrigin,
): "permitted" | "exception" | "refused" {
  return ORIGIN_RULE_BY_EGRESS[egress][origin];
}

function leafFieldName(path: string): string {
  return (path.split(".").at(-1) ?? "").replace(/\[\]$/, "");
}

function indexDeclaredOrigins(
  dispositions: readonly SurfaceLeafOrigin[],
  violations: string[],
): ReadonlyMap<string, SurfaceLeafOrigin> {
  const declared = new Map<string, SurfaceLeafOrigin>();
  for (const entry of dispositions) {
    const key = `${entry.surface}|${entry.path}`;
    if (declared.has(key)) {
      violations.push(`${key}: declared twice`);
      continue;
    }
    declared.set(key, entry);
  }
  return declared;
}

function leafViolation(
  surface: RedactionSurface,
  leaf: SurfaceLeaf,
  entry: SurfaceLeafOrigin | undefined,
  decision: ReturnType<typeof EGRESS_DECISION_LEAVES.get>,
): string | undefined {
  if (entry === undefined) {
    return `${surface.id} (${surface.egress}) leaf "${leaf.path}" is ${leaf.kind} and carries no declared `
      + "origin; add it to SURFACE_LEAF_ORIGINS in "
      + "tests/architecture/logs/helpers/redaction-surface-audit.ts — a wire field is not "
      + "reviewed until somebody says where its bytes come from";
  }
  const rule = decision !== undefined && decision.egress === surface.egress && decision.origin === entry.origin
    ? "exception"
    : originRule(surface.egress, entry.origin);
  if (rule === "refused") {
    return `${surface.id} (${surface.egress}) leaf "${leaf.path}" is declared ${entry.origin}, which a `
      + `${surface.egress} surface may not carry at all; redact it at the producer or move the field`;
  }
  if (rule === "exception" && entry.exception === undefined) {
    return `${surface.id} (${surface.egress}) leaf "${leaf.path}" is declared ${entry.origin}, which needs `
      + "a written exception naming the decision that admits it";
  }
  const field = leafFieldName(leaf.path);
  if (field.endsWith("Redacted") && entry.origin !== "declared-redacted" && !isWaivedRedactedName(field)) {
    return `${surface.id} leaf "${leaf.path}" is named as if it were redacted but is declared `
      + `${entry.origin}; redact it at the producer or waive the NAME in REDACTED_NAME_WAIVERS `
      + "with a reason — a suffix that promises what the producer does not do is worse than no "
      + "suffix at all";
  }
  if (rule === "permitted" && entry.exception !== undefined) {
    return `${surface.id} (${surface.egress}) leaf "${leaf.path}" carries an exception it does not need `
      + `(${entry.origin} is permitted here); an unnecessary exception hides the ones that matter`;
  }
  return undefined;
}

function auditSurfaceLeaves(
  { surface, leaves }: { surface: RedactionSurface; leaves: readonly SurfaceLeaf[] },
  declared: ReadonlyMap<string, SurfaceLeafOrigin>,
  reached: Set<string>,
  violations: string[],
): void {
  for (const leaf of leaves) {
    const key = `${surface.id}|${leaf.path}`;
    const decision = EGRESS_DECISION_LEAVES.get(key);
    if (leaf.kind !== "free-text" && leaf.kind !== "open-json" && decision === undefined) continue;
    reached.add(key);
    const violation = leafViolation(surface, leaf, declared.get(key), decision);
    if (violation !== undefined) violations.push(violation);
  }
}

export function auditSurfaceOrigins(
  surfaces: readonly RedactionSurface[],
  dispositions: readonly SurfaceLeafOrigin[],
): readonly string[] {
  return prepareSurfaceOriginAudit(surfaces)(dispositions);
}

export function prepareSurfaceOriginAudit(
  surfaces: readonly RedactionSurface[],
  readLeaves = surfaceLeaves,
): (dispositions: readonly SurfaceLeafOrigin[]) => readonly string[] {
  const prepared = surfaces.map(surface => ({ surface, leaves: readLeaves(surface.schema) }));
  const surfaceIds = new Set(surfaces.map(({ id }) => id));
  return (dispositions) => {
    const violations: string[] = [];
    const declared = indexDeclaredOrigins(dispositions, violations);
    for (const entry of dispositions) {
      if (!surfaceIds.has(entry.surface)) {
        violations.push(`${entry.surface}|${entry.path}: names no registered surface`);
      }
    }

    const reached = new Set<string>();
    for (const entry of prepared) {
      auditSurfaceLeaves(entry, declared, reached, violations);
    }
    for (const key of declared.keys()) {
      if (!reached.has(key) && surfaceIds.has(key.split("|")[0] ?? "")) {
        violations.push(`${key}: declared origin for a leaf the surface no longer carries`);
      }
    }
    return violations;
  };
}
