import { createHash } from "node:crypto";
import type { z } from "zod";
import type { AssistantProposalOptions } from "../../models/dashboard/assistant.js";
import type { WorkbookActiveSelectionSchema } from "../../models/dashboard/workbook-library.js";
import { FingerprintSchema, type Fingerprint } from "../../rules/identity/ids.js";
import { canonicalJsonStringify, JsonValueSchema, type JsonValue } from "../../rules/validation/canonical-json.js";
import { workflowDryRunSupport, type AnyWorkflowDescriptor } from "../../workflow-kit/workflow.js";
import type { ActiveStartConflict } from "../runs/start/plan.js";
import type { requireTrustRun } from "../runs/trust/run-reader.js";
import { AssistantToolRefusal } from "./plugins/plugin.js";
import { guardsStart, type ProposalDuplicate } from "./proposal-guard.js";
import type { RunRecord } from "../../models/run/record.js";
import type { AssistantTypedProposalPorts, PlannedInputs } from "./typed-proposals.js";

export function refuse(code: "ASSISTANT_PROPOSAL_REFUSED" | "ASSISTANT_PROPOSAL_CHANGED" | "ASSISTANT_READ_STALE" = "ASSISTANT_PROPOSAL_REFUSED"): never { throw new AssistantToolRefusal(code); }
export const same = (left: unknown, right: unknown) => canonicalJsonStringify(JsonValueSchema.parse(left)) === canonicalJsonStringify(JsonValueSchema.parse(right));
function reviewedBinding(planned: Readonly<{ fingerprints: Record<string, string>; rerun?: unknown }>, stored: PlannedInputs) {
  const { inputFingerprint: _input, ...fingerprints } = planned.fingerprints;
  const stable = (value: unknown): unknown => value === stored.capturedAt ? "captured-at" : Array.isArray(value) ? value.map(stable)
    : value !== null && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, stable(item)])) : value;
  const runs = stored.runs.map(run => ({ input: run.input, rawInput: run.rawInput, workbookReferences: run.workbookReferences ?? null }));
  return FingerprintSchema.parse(createHash("sha256").update(canonicalJsonStringify(JsonValueSchema.parse(stable({ fingerprints, rerun: planned.rerun ?? null, runs })))).digest("hex"));
}
export type PdfRoster = Readonly<{ references: readonly z.infer<typeof WorkbookActiveSelectionSchema>[]; names: readonly string[] }>;
type StartOptions = Omit<AssistantProposalOptions, "priority"> & Partial<Pick<AssistantProposalOptions, "priority">>;
type Rerun = Readonly<{ source: JsonValue; steps: readonly string[] }>;
export type StartEntry = Readonly<{ submission: JsonValue; fileName?: string; subtitle?: string; attachmentId?: string; rerun?: Rerun; sourceRun?: RunRecord }>;
export const duplicateReview = ({ run, status }: ProposalDuplicate) => ({ runId: run.envelope.runId, status });
type DuplicateReview = ReturnType<typeof duplicateReview>;
export const unreviewedDuplicate = (matches: readonly ProposalDuplicate[], admitted: readonly DuplicateReview[]) => matches.find(({ run, status }) =>
  !admitted.some(review => review.runId === run.envelope.runId && review.status === status));
export const startBinding = (reviewed: Fingerprint, duplicates: readonly DuplicateReview[]) => duplicates.length === 0 ? reviewed : FingerprintSchema.parse(createHash("sha256")
  .update(canonicalJsonStringify(["include-duplicates", reviewed, duplicates.toSorted((a, b) => a.runId.localeCompare(b.runId))])).digest("hex"));
export class ActiveStartRefusal extends AssistantToolRefusal {
  constructor(readonly conflict: ActiveStartConflict) { super("ASSISTANT_PROPOSAL_REFUSED"); }
}
export function startable(ports: AssistantTypedProposalPorts, workflowId: string, dryRun: boolean) {
  const descriptor = ports.descriptors.resolve(workflowId);
  if (!descriptor || !ports.served(descriptor.id) || descriptor.surfaces.inputRun?.assistantOnly || (dryRun && workflowDryRunSupport(descriptor).state !== "supported")) refuse();
  return descriptor;
}
export function rerunSource(ports: AssistantTypedProposalPorts, run: ReturnType<typeof requireTrustRun>) {
  const values = ports.rerunValues({ runId: run.envelope.runId, expectedVersion: run.version });
  if (values.state !== "available") refuse();
  const { snapshot } = values, input = snapshot.sourceInput, steps = snapshot.steps.map(step => step.key);
  if (input.state !== "available") refuse();
  return { workflowId: snapshot.source.workflow, submission: JsonValueSchema.parse(input.value),
    rerun: { source: JsonValueSchema.parse({ runId: snapshot.source.runId, expectedVersion: snapshot.source.version, intent: "rerun", selectedStepKeys: steps, copiedFrom: [] }), steps } };
}

type PlanRequest = Readonly<{
  descriptor: AnyWorkflowDescriptor;
  entry: StartEntry;
  dryRun: boolean;
  options: StartOptions;
  signal: AbortSignal;
  roster?: PdfRoster;
}>;
type Plan = ReturnType<AssistantTypedProposalPorts["plans"]["plan"]>;

function validateOptions(planned: Plan, inputs: PlannedInputs, { descriptor, dryRun, options, entry: { rerun } }: PlanRequest) {
  if (planned.workflowId !== descriptor.id || planned.dryRun !== dryRun || planned.planned.length !== 1 || inputs.runs.length !== 1
    || planned.refused.length > 0 || planned.omittedSteps !== undefined || (rerun === undefined) !== (planned.rerun === undefined)
    || planned.browserMode !== options.browserMode || planned.captureBrowserScreenshots !== options.captureBrowserScreenshots
    || (options.priority !== undefined && planned.priority !== options.priority)) refuse();
}

export async function planOne(ports: AssistantTypedProposalPorts, input: PlanRequest) {
  const { descriptor, entry: { submission, rerun }, dryRun, options, signal, roster } = input;
  const request = { workflowId: descriptor.id, submissions: [submission], dryRun, browserMode: options.browserMode, captureBrowserScreenshots: options.captureBrowserScreenshots,
    ...(roster === undefined ? {} : { workbookReferences: roster.references }),
    ...(rerun === undefined ? {} : { rerunSource: rerun.source, selectedStepKeys: [...rerun.steps] }) };
  if (!guardsStart(descriptor, dryRun)) await ports.plans.prepare?.(request, signal);
  let conflict: ActiveStartConflict | undefined;
  const planned = ports.plans.plan(request, blocker => { conflict = blocker; });
  if (conflict !== undefined && planned.refused.some(item => item.code === "active-run-exists")) throw new ActiveStartRefusal(conflict);
  const [row] = planned.planned, inputs = ports.plannedInputs(planned.startPlanId), [stored] = inputs?.runs ?? [];
  if (inputs === undefined || row === undefined || stored === undefined) refuse();
  validateOptions(planned, inputs, input);
  if (rerun === undefined && !same(stored.rawInput, submission)) refuse();
  return { planned, row, input: stored.input, reviewed: reviewedBinding(planned, inputs) };
}
