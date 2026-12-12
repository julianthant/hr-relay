import { StartPlanRequestSchema, StartPlanWireSchema, type StartPlanRequest } from "../../../models/dashboard/start-plan.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../models/failures/error-catalog.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { DashboardClient } from "../../client/index.js";

export function launchPlanIdentityMismatch(): Error {
  const failure = formatErrorCatalogFailure(createErrorCatalogFailure("BOUNDARY_VALIDATION_FAILED", { source: "http-response" }));
  return Object.assign(new Error(failure.text), failure, { name: "RUN_LAUNCH_PLAN_IDENTITY_MISMATCH" });
}
type PlanClient = Pick<DashboardClient, "submitStartPlan">;
type PlanWire = ReturnType<typeof StartPlanWireSchema.parse>;

function planRerunMatches(plan: PlanWire, request: StartPlanRequest): boolean {
  return canonicalJsonStringify(plan.rerun?.source ?? null) === canonicalJsonStringify(request.rerunSource ?? null)
    && (request.warningAcknowledgment === undefined || plan.rerun?.acknowledgment === request.warningAcknowledgment);
}

function planIdentityMatches(plan: PlanWire, request: StartPlanRequest, actorId: string): boolean {
  return plan.workflowId === request.workflowId && plan.plannedBy === actorId && plan.dryRun === request.dryRun
    && (plan.browserMode === undefined || plan.browserMode === request.browserMode)
    && (plan.captureBrowserScreenshots === undefined || plan.captureBrowserScreenshots === request.captureBrowserScreenshots)
    && plan.priority === (request.priority ?? "interactive")
    && planRerunMatches(plan, request);
}

function refusedEntriesMatch(refusedEntries: readonly number[], plannedCount: number, entryCount: number): boolean {
  return new Set(refusedEntries).size === refusedEntries.length
    && refusedEntries.every(entry => entry >= 1 && entry <= entryCount)
    && plannedCount + refusedEntries.length === entryCount;
}

type WorkbookSelection = NonNullable<StartPlanRequest["workbookReferences"]>[number];
type PlannedReference = NonNullable<PlanWire["planned"][number]["workbookReferences"]>[number];

function referenceMatches(reference: PlannedReference, selection: WorkbookSelection | undefined): boolean {
  return selection !== undefined && selection.libraryId === reference.libraryId && selection.expectedVersion === reference.version
    && reference.worksheets.length === 1 && reference.worksheets[0]?.sheetId === selection.sheetId
    && canonicalJsonStringify(selection.selectedRow ?? null) === canonicalJsonStringify(reference.selectedRow ?? null);
}

function plannedReferencesMatch(planned: PlanWire["planned"][number], selections: readonly WorkbookSelection[]): boolean {
  const references = planned.workbookReferences ?? [];
  return references.length === selections.length
    && new Set(references.map(reference => JSON.stringify([reference.libraryId, reference.version, reference.worksheets[0]?.sheetId]))).size === references.length
    && references.every((reference, referenceIndex) => referenceMatches(reference, selections[referenceIndex]));
}

export async function previewPlan(client: PlanClient, actorId: string, input: unknown) {
  const request = StartPlanRequestSchema.parse(input);
  const plan = StartPlanWireSchema.parse(await client.submitStartPlan(request));
  const selections = request.workbookReferences ?? [];
  if (!planIdentityMatches(plan, request, actorId) || selections.some(selection => selection.entry > request.submissions.length)) throw launchPlanIdentityMismatch();
  const retained = request.submissions.length === 0 && request.rerunSource !== undefined;
  const refusedEntries = plan.refused.map(refusal => refusal.entry);
  if (!refusedEntriesMatch(refusedEntries, plan.planned.length, retained ? 1 : request.submissions.length)) throw launchPlanIdentityMismatch();
  if (retained) return plan;
  const acceptedEntries = request.submissions.flatMap((_, index) => refusedEntries.includes(index + 1) ? [] : [index + 1]);
  if (!plan.planned.every((planned, index) => plannedReferencesMatch(planned, selections.filter(selection => selection.entry === acceptedEntries[index])))) throw launchPlanIdentityMismatch();
  return plan;
}
