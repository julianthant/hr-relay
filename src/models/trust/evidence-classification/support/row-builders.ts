import { GateIdSchema, TaskIdSchema, WorkflowIdSchema } from "../../../../rules/identity/ids.js";
import { declareUcpathReadEvidence } from "../../ucpath-read-evidence.js";
import type { EvidenceValueScope } from "../../evidence-classification.js";

export function evidenceScopeKey(scope: EvidenceValueScope): string {
  if (scope.kind === "task-output") return `task-output:${scope.taskId}`;
  if (scope.kind === "write-proof") return `write-proof:${scope.taskId}`;
  if (scope.kind === "gate-result") return `gate-result:${scope.workflowId}/${scope.gateId}`;
  return `${scope.kind}:${scope.workflowId}`;
}

/** `safe-diagnostic` + `allow` — a value about the transaction, not the person. */
export function open(scope: EvidenceValueScope, ...paths: readonly string[]): unknown[] {
  return paths.map((path) => ((["dateChangeComments", "timekeeperComments", "observedExistingComments"].includes(path.split(".").at(-1) ?? "") || path.endsWith("timekeeper.comments.value"))
    || (path.split(".").at(-1) === "evidenceDigest" && evidenceScopeKey(scope).includes("separations")))
    ? { scope, path, classification: "direct-identifier", transform: "drop" }
    : { scope, path, classification: "safe-diagnostic", transform: "allow" });
}

/** `direct-identifier` + `last4` — the widest transform ref clock-config-secrets permits for one. */
export function person(scope: EvidenceValueScope, ...paths: readonly string[]): unknown[] {
  return paths.map((path) => ({ scope, path, classification: "direct-identifier", transform: "last4" }));
}

/** `sensitive-hr` + `count` — how many, without naming anyone not selected. */
export function population(scope: EvidenceValueScope, ...paths: readonly string[]): unknown[] {
  return paths.map((path) => ({ scope, path, classification: "sensitive-hr", transform: "count" }));
}

export function privateHr(scope: EvidenceValueScope, ...paths: readonly string[]): unknown[] {
  return paths.map(path => ({ scope, path, classification: "sensitive-hr", transform: "drop" }));
}

export const workflowInput = (id: string): EvidenceValueScope =>
  ({ kind: "workflow-input", workflowId: WorkflowIdSchema.parse(id) });
export const workflowResult = (id: string): EvidenceValueScope =>
  ({ kind: "workflow-result", workflowId: WorkflowIdSchema.parse(id) });
export const taskOutput = (id: string): EvidenceValueScope =>
  ({ kind: "task-output", taskId: TaskIdSchema.parse(id) });
export const gateResult = (workflowId: string, gateId: string): EvidenceValueScope => ({
  kind: "gate-result",
  workflowId: WorkflowIdSchema.parse(workflowId),
  gateId: GateIdSchema.parse(gateId),
});
export const writeProof = (id: string): EvidenceValueScope =>
  ({ kind: "write-proof", taskId: TaskIdSchema.parse(id) });

export const ucpathReadEvidence = declareUcpathReadEvidence({
  open, person, population, privateHr, workflowInput, workflowResult, taskOutput,
});
export const OCR_FORM_PAGE = taskOutput("ocr/extract-form-page");

export function identifierDigest(scope: EvidenceValueScope, ...paths: readonly string[]): unknown[] {
  return paths.map(path => ({ scope, path, classification: "direct-identifier", transform: "digest" }));
}
