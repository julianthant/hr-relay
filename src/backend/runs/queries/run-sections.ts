import { decisionAnswerer } from "../decisions/decision-answer.js";
import {
  RunDetailSectionResponseSchema,
  type RunDetailSectionResponse,
  type RunWorkbookWritesWire,
} from "../../../models/dashboard/run-detail.js";
import { RunIdSchema } from "../../../rules/identity/ids.js";
import { SectionUnavailableError } from "../commands/refusals.js";
import type { RunDetailQueryDeps } from "./run-detail-types.js";
import { requireTrustRun } from "../trust/run-reader.js";
import { readRunCaptureSection } from "./run-captures.js";
import { buildDataSection } from "./data.js";
import { availableSections, runWorkflowAvailable } from "./run-detail/availability.js";
import { buildGateParkSection } from "./run-detail/gate-park.js";
import { buildLogsSection } from "./run-detail/logs.js";
import { buildReceiptFailureSection } from "./run-detail/receipts-failures.js";
import type { RunNoteScanCache } from "./run-logs.js";
import { buildOcrReviewSection } from "./ocr-review.js";
import { readLogOrder } from "./stored-run-read.js";
import { buildRunWorkbookSection } from "../workbooks.js";
import { serveRunProjection, type ServedRunProjection } from "../projections/served-run-projection.js";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../../models/dashboard/projection.js";
import { RunDetailSectionSchema } from "../../../models/dashboard/primitives.js";

export async function readRunSection(
  deps: RunDetailQueryDeps,
  runId: string,
  sectionInput: string,
  { cursorInput, signal }: { cursorInput?: string; signal?: AbortSignal } = {}
): Promise<ServedRunProjection<RunDetailSectionResponse>> {
  RunIdSchema.parse(runId);
  const section = RunDetailSectionSchema.parse(sectionInput);
  if (section === "captures") return serveSection(deps, runId, await readRunCaptureSection(deps, runId, signal));
  return buildRunSection(deps, runId, section, { cursorInput });
}

export function buildRunSection(
  deps: RunDetailQueryDeps,
  runId: string,
  sectionInput: string,
  { cursorInput, noteScanCache }: { cursorInput?: string; noteScanCache?: RunNoteScanCache } = {}
): ServedRunProjection<RunDetailSectionResponse> {
  const section = RunDetailSectionSchema.parse(sectionInput);
  return serveSection(deps, runId, projectSection(deps, runId, section, { cursorInput, noteScanCache }));
}

function serveSection(deps: RunDetailQueryDeps, runId: string, projection: RunDetailSectionResponse): ServedRunProjection<RunDetailSectionResponse> {
  const context = projection.section === "context-data" || projection.section === "context-attempts";
  const reader = context ? deps.canonical?.reader ?? deps.runReader : deps.runReader;
  const run = projection.section === "context-data" && projection.payload.state === "deleted" ? undefined : requireTrustRun(reader, runId);
  return serveRunProjection(RunDetailSectionResponseSchema, projection, run, id => deps.authority.getRun(id));
}

function buildWorkbookSection(deps: RunDetailQueryDeps, runId: string): RunWorkbookWritesWire {
  const canonical = deps.canonical;
  if (canonical === undefined) throw new SectionUnavailableError("Workbook reference authority is unavailable.");
  const payload = canonical.database.withAuthorityReadSnapshot(() => {
    const run = requireTrustRun(deps.runReader, runId);
    const registered = runWorkflowAvailable(deps, run);
    if (!availableSections(registered, run).includes("workbook-writes")) {
      throw new SectionUnavailableError(registered ? "Workbook reference authority is unavailable." : UNAVAILABLE_WORKFLOW_LABEL);
    }
    return buildRunWorkbookSection(canonical.database.authority, run,
      deps.operatorName === undefined ? undefined : decisionAnswerer(canonical.database.authority.commands, deps.operatorName),
      canonical.descriptors.resolve(run.envelope.workflow));
  });
  const inLogOrder = readLogOrder(deps, runId);
  return { ...payload, operations: payload.operations.map(operation => ({ ...operation, native: inLogOrder(operation.native) })),
    ...(payload.referenceChoices === undefined ? {} : {
      referenceChoices: payload.referenceChoices.map(choice => ({ ...choice, native: inLogOrder(choice.native) })) }) };
}

function projectSection(deps: RunDetailQueryDeps, runId: string, section: RunDetailSectionResponse["section"],
  { cursorInput, noteScanCache }: { cursorInput: string | undefined; noteScanCache: RunNoteScanCache | undefined }): RunDetailSectionResponse {
  switch (section) {
    case "workbook-writes":
      return { section, payload: buildWorkbookSection(deps, runId) };
    case "context-data":
    case "context-attempts":
      return buildDataSection(deps, runId, section);
    case "logs":
      return buildLogsSection(deps, runId, cursorInput, noteScanCache);
    case "receipt":
    case "failure":
      return buildReceiptFailureSection(deps, runId, section);
    case "parked-write":
    case "identity-gate":
      return buildGateParkSection(deps, runId, section);
    case "captures":
    case "people":
    case "context-evidence": {
      const authority = requireTrustRun(deps.runReader, runId);
      const served = availableSections(runWorkflowAvailable(deps, authority), authority, deps.trust);
      throw new SectionUnavailableError(
        `section ${section} is not available for run ${runId}; served sections are ${served.join(", ")}`,
      );
    }
    case "review": return buildOcrReviewSection(deps, runId);
  }
}
