import { z } from "zod";
import { searchPartitionDay } from "../../models/dashboard/search-calendar.js";
import type { ErrorCatalogCode } from "../../models/failures/error-catalog.js";
import type { RunRecord } from "../../models/run/record.js";
import type { RunEvidenceReceipt } from "../../models/trust/evidence.js";
import { KualiDocumentNumberSchema } from "../../models/ui/kuali-document-identity.js";
import { EidSchema, FingerprintSchema } from "../../rules/identity/ids.js";
import { workflowDryRunSupport, type AnyWorkflowDescriptor } from "../../workflow-kit/workflow.js";
import type { ActiveStartConflict } from "../runs/start/plan.js";
import { hasProtectedSubject } from "../runs/start/protected-input.js";
import { assertTrustEvidenceIdentity } from "../runs/trust/run-reader.js";
import { AssistantToolRefusal } from "./plugins/plugin.js";

export type ProposalCheckFailure = Readonly<{ code: ErrorCatalogCode; text: string }>;
export type ApplyingStart = Readonly<{ commandId: string; startPlanId: string }>;
export interface AssistantProposalGuard {
  runs(workflowId: string, applying?: ApplyingStart): readonly RunRecord[];
  receipt(runId: string): RunEvidenceReceipt | undefined;
  preflight(descriptor: AnyWorkflowDescriptor, signal: AbortSignal): Promise<ProposalCheckFailure | undefined>;
}
export type ProposalDuplicate = Readonly<{ run: RunRecord; status: "filed" | "operator-confirmed" | "completed" | "waiting" | "queued" | "running" }>;

export function guardsStart(descriptor: AnyWorkflowDescriptor, dryRun: boolean): boolean {
  if (dryRun) return false;
  const support = workflowDryRunSupport(descriptor);
  return support.state !== "unsupported" || support.reason !== "no-transaction-node";
}

const employee = z.object({ emplId: EidSchema });
const account = z.object({ email: z.email() });
const kualiDocument = z.object({ documentNumber: KualiDocumentNumberSchema });
const artifact = z.object({ document: z.object({ sha256: FingerprintSchema }) });

export function proposalSubject(descriptor: AnyWorkflowDescriptor, input: unknown): string {
  let subject: string | undefined;
  switch (descriptor.inputSubject) {
    case "eid": subject = employee.safeParse(input).data?.emplId; break;
    case "email": subject = account.safeParse(input).data?.email.toLowerCase(); break;
    case "document": subject = kualiDocument.safeParse(input).data?.documentNumber ?? artifact.safeParse(input).data?.document.sha256; break;
  }
  if (subject === undefined) throw new AssistantToolRefusal("ASSISTANT_PROPOSAL_REFUSED");
  return subject;
}

function runSubject(descriptor: AnyWorkflowDescriptor, run: RunRecord): string | undefined {
  if (run.envelope.workflow !== descriptor.id) throw new AssistantToolRefusal("ASSISTANT_READ_STALE");
  if (hasProtectedSubject(run.input.parsed.protectedBindings)) return undefined;
  return proposalSubject(descriptor, run.input.parsed.value);
}

const isRealDuplicate = (run: RunRecord) => !run.envelope.dryRun && (run.lifecycle.state !== "terminal" || run.lifecycle.outcome === "done");

export function proposalDuplicates(guard: AssistantProposalGuard, descriptor: AnyWorkflowDescriptor, subjects: ReadonlySet<string>, applying?: ApplyingStart) {
  const bySubject = new Map<string, ProposalDuplicate[]>();
  for (const run of guard.runs(descriptor.id, applying)) {
    if (!isRealDuplicate(run)) continue;
    const subject = runSubject(descriptor, run);
    if (subject === undefined || !subjects.has(subject)) continue;
    const rows = bySubject.get(subject) ?? [];
    rows.push({ run, status: duplicateStatus(run, guard) });
    bySubject.set(subject, rows);
  }
  return bySubject;
}

/** A start planner refusal can also come from an active dry run. */
export function activeProposalConflict(guard: AssistantProposalGuard, descriptor: AnyWorkflowDescriptor, subject: string, conflict: ActiveStartConflict): ProposalDuplicate | undefined {
  const run = guard.runs(descriptor.id).find(run => run.envelope.itemId === conflict.itemId && run.envelope.runId === conflict.runId
    && (run.lifecycle.state !== "terminal" || isRealDuplicate(run)) && runSubject(descriptor, run) === subject);
  return run === undefined ? undefined : { run, status: duplicateStatus(run, guard) };
}

function duplicateStatus(run: RunRecord, guard: AssistantProposalGuard): ProposalDuplicate["status"] {
  if (run.lifecycle.state === "terminal") {
    const receipt = guard.receipt(run.envelope.runId);
    if (receipt !== undefined) assertTrustEvidenceIdentity(run, receipt, "receipt");
    if (receipt?.actions.some(action => action.proved?.proofSource === "operator-attestation")) return "operator-confirmed";
    return receipt?.result === "verified-done" && receipt.confidence === "verified" ? "filed" : "completed";
  }
  if (run.lifecycle.state === "parked-gate" || run.lifecycle.state === "parked-write" || run.pause?.state === "paused") return "waiting";
  return run.lifecycle.state === "queued" ? "queued" : "running";
}

export function duplicateReason({ run, status }: ProposalDuplicate): string {
  if (run.lifecycle.state === "terminal") {
    const [, month, day] = searchPartitionDay(new Date(run.lifecycle.endedAt)).split("-");
    const description = status === "operator-confirmed" ? "confirmed by the operator" : status;
    return `already ${description} ${String(Number(month))}/${String(Number(day))}`;
  }
  return `already ${status}${run.envelope.dryRun ? " (dry run)" : ""}`;
}
