import { TERMINAL_QUEUE_STATUSES, UNAVAILABLE_WORKFLOW_ID, UNAVAILABLE_WORKFLOW_LABEL, type QueueRecordMembers, type QueueSurfaceWire } from "../../../../models/dashboard/projection.js";
import type { QueueParent } from "../../../../models/dashboard/queue-parent.js";
import { searchPartitionDay } from "../../../../models/dashboard/search-calendar.js";
import { runClaim, type RunRecord } from "../../../../models/run/record.js";
import { projectReceiptForOperator, type OperatorReceiptProjection } from "../../../../models/trust/evidence.js";
import { LocalDateSchema } from "../../../../rules/identity/ids.js";
import { deriveRunStatus, panelKindOf } from "../../../../rules/runs/run-status.js";
import { ProjectionDegradedError } from "../../commands/refusals.js";
import { OcrReviewRefusedError } from "../../../processing/ocr/review-authority.js";
import { isStoredRecordIntegrityFailure } from "../../../storage/sqlite/authority-errors.js";
import { readDisplayEvidence } from "../../../storage/sqlite/preview-result.js";
import { readStoredRunTitle, storedWorkflowView } from "../../queries/stored-run-read.js";
import { runStatePresentation } from "../run-state-presentation.js";
import { resolveResultTitle, resolveSubjectTitle } from "../run-subject-title.js";
import { RunSubjectTitleSchema, serveRunProjection } from "../served-run-projection.js";
import type { QueueProjectionReadDeps } from "./projection-types.js";

type LinkedRunView = QueueSurfaceWire["linkedRuns"][number];
type Presentation = ReturnType<typeof runStatePresentation>;
type ReviewAvailability = boolean | "unavailable";

function reviewUnavailable(error: unknown) {
  return error instanceof OcrReviewRefusedError || isStoredRecordIntegrityFailure(error);
}

export function queueReview(available: ReviewAvailability, read: () => QueueRecordMembers | undefined) {
  const records = available === "unavailable" ? undefined : readDisplayEvidence(read, reviewUnavailable);
  return { reviewAvailable: available === true && records?.state === "available", recordMembers: records?.value,
    recordsUnavailable: records?.state !== "available" };
}

type RowReadSource = Pick<QueueProjectionReadDeps, "descriptors"> & Readonly<{
  reader: Pick<QueueProjectionReadDeps["reader"], "read">;
  authority: Pick<QueueProjectionReadDeps["authority"], "delegationWait" | "getReceipt" | "heldDuoLeases"
    | "latestCheckpoint" | "queueParents" | "reviewAvailable" | "runStateFacts" | "workerMembers">;
}>;

export function openQueueRowRead(deps: RowReadSource, options: Readonly<{
  runs?: readonly RunRecord[];
  parents?: ReadonlyMap<string, QueueParent | null>;
  cacheReview?: boolean;
}> = {}): QueueRowRead {
  return new QueueRowRead(deps, options.runs ?? [], options.parents, options.cacheReview === true);
}

export function servedWorkflowId(descriptors: RowReadSource["descriptors"], workflowId: RunRecord["envelope"]["workflow"]) {
  return descriptors.resolve(workflowId) === undefined ? UNAVAILABLE_WORKFLOW_ID : workflowId;
}

export type { QueueRowRead };

class QueueRowRead {
  readonly earlierSaveRuns = new Map<string, string>();
  readonly #runs: Map<string, RunRecord>;
  readonly #parents: Map<string, QueueParent | null>;
  readonly #links = new Map<string, LinkedRunView>();
  readonly #receipts = new Map<string, OperatorReceiptProjection | undefined>();
  readonly #titles = new Map<string, string>();
  readonly #presentation = new Map<string, Presentation>();
  readonly #reviewAvailability: Map<string, ReviewAvailability> | undefined;
  readonly #deps: RowReadSource;

  constructor(deps: RowReadSource, runs: readonly RunRecord[], parents: ReadonlyMap<string, QueueParent | null> | undefined,
    cacheReview: boolean) {
    this.#deps = deps;
    this.#runs = new Map(runs.map(run => [run.envelope.runId, run]));
    this.#parents = new Map(parents);
    for (const run of runs) if (run.envelope.parent === undefined) this.#parents.set(run.envelope.runId, null);
    this.#reviewAvailability = cacheReview ? new Map() : undefined;
  }

  runs(): IterableIterator<RunRecord> {
    return this.#runs.values();
  }

  knownRun(runId: string): RunRecord | undefined {
    return this.#runs.get(runId);
  }

  rememberRun(run: RunRecord): void {
    this.#runs.set(run.envelope.runId, run);
  }

  rememberParent(runId: string, parent: QueueParent | null): void {
    this.#parents.set(runId, parent);
  }

  presentation(run: RunRecord): Presentation {
    const id = run.envelope.runId;
    const held = this.#presentation.get(id);
    if (held !== undefined) return held;
    const state = runStatePresentation(run, this.#deps.authority.runStateFacts);
    this.#presentation.set(id, state);
    return state;
  }

  findRun(runId: string): RunRecord | undefined {
    const known = this.#runs.get(runId);
    if (known !== undefined) return known;
    const existence = this.#deps.reader.read(runId);
    if (existence.state !== "present" || existence.disposition !== "live") return undefined;
    this.#runs.set(runId, existence.run);
    return existence.run;
  }

  readRun(runId: string): RunRecord {
    const run = this.findRun(runId);
    if (run === undefined) throw new ProjectionDegradedError("run-summary-source-missing");
    return run;
  }

  parentFact(run: RunRecord): QueueParent | null {
    if (run.envelope.parent === undefined) return null;
    if (!this.#parents.has(run.envelope.runId)) {
      for (const [runId, parent] of this.#deps.authority.queueParents([run.envelope])) this.#parents.set(runId, parent);
    }
    const parent = this.#parents.get(run.envelope.runId);
    if (parent === undefined || parent === null || parent.runId !== run.envelope.parent.runId) throw new ProjectionDegradedError("queue-parent-source-unavailable");
    return parent;
  }

  reviewAvailable(runId: string): ReviewAvailability {
    const cached = this.#reviewAvailability?.get(runId);
    if (cached !== undefined) return cached;
    const result = readDisplayEvidence(() => this.#deps.authority.reviewAvailable?.(runId) === true, reviewUnavailable);
    const available = result.state === "available" ? result.value : "unavailable";
    this.#reviewAvailability?.set(runId, available);
    return available;
  }

  runLink(run: RunRecord, waitView?: "timeline"): LinkedRunView {
    const key = `${waitView ?? "canonical"}:${run.envelope.runId}`;
    const known = this.#links.get(key);
    if (known !== undefined) return known;
    const wait = this.#deps.authority.delegationWait?.(run.envelope.runId, waitView);
    const status = this.status(run, wait);
    const link: LinkedRunView = { runId: run.envelope.runId, partitionDay: LocalDateSchema.parse(searchPartitionDay(new Date(run.envelope.enqueuedAt))),
      workflowId: servedWorkflowId(this.#deps.descriptors, run.envelope.workflow), label: this.#deps.descriptors.resolve(run.envelope.workflow)?.label ?? UNAVAILABLE_WORKFLOW_LABEL,
      panelKind: panelKindOf(run.envelope.shape, this.reviewAvailable(run.envelope.runId) === true),
      status: waitView === "timeline" && status === "running" && wait?.consumedHandoff === true ? "queued" : status };
    this.#links.set(key, link);
    return link;
  }

  receipt(run: RunRecord, status: QueueSurfaceWire["status"]): OperatorReceiptProjection | undefined {
    if (this.#receipts.has(run.envelope.runId)) return this.#receipts.get(run.envelope.runId);
    const stored = TERMINAL_QUEUE_STATUSES.has(status) ? this.#deps.authority.getReceipt(run.envelope.runId) : undefined;
    const receipt = stored === undefined ? undefined : projectReceiptForOperator(stored);
    this.#receipts.set(run.envelope.runId, receipt);
    return receipt;
  }

  title(run: RunRecord, receipt: OperatorReceiptProjection | undefined): string {
    const known = this.#titles.get(run.envelope.runId);
    if (known !== undefined) return known;
    const { workflow: workflowId, itemId } = run.envelope;
    const descriptor = this.#deps.descriptors.resolve(workflowId);
    const title = serveRunProjection(RunSubjectTitleSchema, readStoredRunTitle(storedWorkflowView(() => descriptor, workflowId), run, () =>
      (descriptor === undefined ? undefined : resolveResultTitle(descriptor, run, receipt?.value))
      ?? resolveSubjectTitle(this.#deps.descriptors.resolve(workflowId)?.subjectProjection, { workflowId, itemId, runId: run.envelope.runId }, this.#deps.authority)
      ?? this.presentation(run).admission?.title ?? run.envelope.runId),
      run, id => this.findRun(id));
    this.#titles.set(run.envelope.runId, title);
    return title;
  }

  operatorWait(run: RunRecord): QueueSurfaceWire["operatorWait"] {
    const claim = runClaim(run);
    if (claim === undefined) return { state: "absent" };
    const worker = this.#deps.authority.workerMembers?.().find(view => view.member.workerId === claim.workerId);
    if (worker?.state !== "running" || worker.activity?.runId !== run.envelope.runId) return { state: "absent" };
    const lease = this.#deps.authority.heldDuoLeases?.(claim.workerId)[0];
    return lease === undefined ? { state: "absent" } : { state: "present", kind: "duo", ...lease };
  }

  status(run: RunRecord, delegationWait = this.#deps.authority.delegationWait?.(run.envelope.runId), operatorWait = this.operatorWait(run)): QueueSurfaceWire["status"] {
    const status = deriveRunStatus({ ...run, delegationWait });
    return status === "running" && operatorWait.state === "present" ? "awaiting-approval" : status;
  }
}
