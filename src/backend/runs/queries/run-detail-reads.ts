import { OCR_PAGE_WORKFLOW_ID } from "../../../models/workflows/ocr-page/input.js";
import { RunIdSchema } from "../../../rules/identity/ids.js";
import { readStoredRunWorkflow } from "./stored-run-read.js";
import { readRunCaptureAvailability } from "./run-captures.js";
import { LogIdentityRefusedError, SectionUnavailableError } from "../commands/refusals.js";
import type { RunDetailQueryDeps } from "./run-detail-types.js";
import type { RunPanel } from "../../../models/dashboard/subscription.js";
import { assertTrustEvidenceIdentity, requireTrustRun } from "../trust/run-reader.js";
import { projectCommittedRunNotes } from "./run-logs.js";
import type { TimelineEventRecord } from "../../../models/events/timeline.js";
import { readRunSection } from "./run-sections.js";
import { RunPanelBatchIdsSchema, RunPanelBatchSchema } from "../../../models/dashboard/run-panel-batch.js";
import { withOperationProof } from "../../storage/configuration/credential-safe-file.js";
import { hasRunDetailReadLane, LanePanelSchema, LanePanelsSchema, PANEL_SECTIONS, readWholePanelLogs, requestRunRead } from "./run-detail/read-lane.js";
import { RowRevisionSchema, RunDetailSectionSchema } from "../../../models/dashboard/primitives.js";
import { DashboardReadModelError } from "../../storage/sqlite/authority-errors.js";
import { RunDetailWireSchema, RunDetailSectionResponseSchema, type RunDetailWire, type RunDetailSectionResponse } from "../../../models/dashboard/run-detail.js";
import { earlierSaveBlocksRetry, earlierSaveOf, failureRetry } from "./run-detail/failure-retry.js";
import { failureDecision } from "./run-detail/receipts-failures.js";
import { runLevelDecision } from "./run-detail-content.js";
import { standaloneOcrPageRoot } from "../lifecycle/standalone-ocr-page-replay.js";

type BuildDetail = typeof import("./run-detail.js").buildRunDetail;

export function childRetryAction(expectedVersion: number): RunDetailWire["childRetry"] {
  return { key: "retry-child", label: "Retry", kind: "command", command: "retry", expectedVersion: RowRevisionSchema.parse(expectedVersion),
    intent: "neutral", icon: "retry", placement: ["banner"] };
}

function pageRetry(deps: RunDetailQueryDeps, runId: string, version: number) {
  const canonical = deps.canonical;
  if (canonical?.verifyOcrRerunPdf === undefined) return;
  return canonical.database.withAuthorityReadSnapshot(() => {
    const { runs, failures } = canonical.database.authority;
    const page = requireTrustRun(canonical.reader, runId);
    if (standaloneOcrPageRoot(runs, page) === undefined) return;
    if (version !== page.version) throw new DashboardReadModelError();
    const { lifecycle } = page;
    if (lifecycle.state !== "terminal" || lifecycle.outcome !== "failed" || lifecycle.failureId === undefined) return;
    const failure = failures.get(lifecycle.failureId);
    if (failure === undefined) throw new LogIdentityRefusedError("missing OCR page failure");
    assertTrustEvidenceIdentity(page, failure, "failure");
    const earlier = earlierSaveOf(canonical, failure, deps);
    const retry = earlierSaveBlocksRetry(earlier) ? undefined : failureRetry(deps, page, failure);
    return { page, failure, earlier, retry };
  });
}

type PageRetry = NonNullable<ReturnType<typeof pageRetry>>;

function withPageRetry(detail: RunDetailWire, proof: PageRetry) {
  assertTrustEvidenceIdentity(proof.page, detail.header, "detail");
  if (detail.header.status !== "failed") throw new DashboardReadModelError();
  const childRetry = proof.retry === undefined ? undefined : childRetryAction(proof.page.version);
  const decision = runLevelDecision({ status: detail.header.status, paused: false, stalled: false, childRetryKey: childRetry?.key });
  return RunDetailWireSchema.parse({ ...detail, childRetry, decision });
}

function withFailureRetry(section: RunDetailSectionResponse, proof: PageRetry) {
  if (section.section !== "failure" || section.payload.state !== "available") return section;
  const { value } = section.payload;
  assertTrustEvidenceIdentity(proof.page, value, "failure");
  if (value.failureId !== proof.failure.failureId || value.fingerprint !== proof.failure.fingerprint) throw new DashboardReadModelError();
  if (value.recovery !== undefined) return section;
  const failure = { ...value, retry: proof.retry };
  return RunDetailSectionResponseSchema.parse({ section: "failure", payload: { state: "available",
    value: { ...failure, decision: failureDecision(failure, proof.earlier) } } });
}

export function completeDetailBody(deps: RunDetailQueryDeps, runId: string, body: string) {
  if (deps.canonical?.verifyOcrRerunPdf === undefined || deps.authority.getRun(runId)?.envelope.workflow !== OCR_PAGE_WORKFLOW_ID) return body;
  const detail = RunDetailWireSchema.parse(JSON.parse(body));
  const proof = pageRetry(deps, runId, detail.rowRevision);
  return proof === undefined ? body : JSON.stringify(withPageRetry(detail, proof));
}

export async function readRunLogSearchBody(deps: RunDetailQueryDeps, runId: string, query: string, { signal, tab }: { signal?: AbortSignal; tab?: string } = {}): Promise<string> {
  const body = await requestRunRead(deps, { kind: "log-search", runId, query }, signal, tab);
  if (body === undefined) throw new SectionUnavailableError("step-note search requires a log reader");
  return body;
}

export async function readRunSectionBody(deps: RunDetailQueryDeps, runId: string, sectionInput: string,
  { cursor, signal, tab }: { cursor?: string; signal?: AbortSignal; tab?: string } = {}): Promise<string> {
  RunIdSchema.parse(runId);
  const section = RunDetailSectionSchema.parse(sectionInput);
  signal?.throwIfAborted();
  const version = section === "failure" && deps.canonical?.verifyOcrRerunPdf !== undefined ? deps.authority.getRun(runId)?.version : undefined;
  const body = section === "captures" ? undefined : await requestRunRead(deps, {
    kind: "section", runId, section, ...(cursor === undefined ? {} : { cursor }),
  }, signal, tab);
  signal?.throwIfAborted();
  if (body !== undefined && version !== undefined) {
    const proof = pageRetry(deps, runId, version);
    if (proof !== undefined) return JSON.stringify(withFailureRetry(RunDetailSectionResponseSchema.parse(JSON.parse(body)), proof));
  }
  return body ?? JSON.stringify(await readRunSection(deps, runId, section, { cursorInput: cursor, signal }));
}

export function readCommittedRunNotes(deps: Pick<RunDetailQueryDeps, "runReader" | "canonical" | "descriptors">, runId: string, notes: readonly TimelineEventRecord[]) {
  const run = requireTrustRun(deps.runReader, runId);
  return projectCommittedRunNotes(run, readStoredRunWorkflow(deps, run), notes, id => {
    const parent = deps.runReader?.read(id);
    return parent?.state === "present" ? parent.run : undefined;
  });
}

export async function readPanels(deps: RunDetailQueryDeps, ids: readonly string[],
  { signal, tab }: { signal: AbortSignal; tab: string | undefined }) {
  const runIds = RunPanelBatchIdsSchema.parse(ids);
  if (!hasRunDetailReadLane(deps)) throw new SectionUnavailableError("run panel batch requires a log reader");
  const targets = await withOperationProof(async () => {
    const items = [];
    for (const runId of runIds) {
      signal.throwIfAborted();
      items.push({ runId, captures: await readRunCaptureAvailability(deps, runId, signal) });
    }
    return items;
  });
  const body = await requestRunRead(deps, { kind: "panels", targets }, signal, tab);
  if (body === undefined) throw new Error("run-read-lane-panel-body-missing");
  const panels = LanePanelsSchema.parse(JSON.parse(body));
  if (panels.length !== runIds.length || panels.some((panel, index) => panel.detail.runId !== runIds[index])) {
    throw new LogIdentityRefusedError("run panel batch identities do not match the request");
  }
  const available = [];
  for (const panel of panels) available.push(await completeLanePanel(deps, panel, signal));
  return RunPanelBatchSchema.parse(available);
}

async function completeLanePanel(deps: RunDetailQueryDeps, panel: ReturnType<typeof LanePanelSchema.parse>, signal: AbortSignal): Promise<AvailablePanel> {
  signal.throwIfAborted();
  const sections = panel.detail.captures?.state === "available"
    ? [await readRunSection(deps, panel.detail.runId, "captures", { signal }), ...panel.sections] : panel.sections;
  signal.throwIfAborted();
  return completePanel(deps, { ...panel, state: "available", sections });
}

type AvailablePanel = Extract<RunPanel, { state: "available" }>;

function completePanel(deps: RunDetailQueryDeps, panel: AvailablePanel): AvailablePanel {
  const { runId, header, rowRevision } = panel.detail;
  const proof = header.workflowId === OCR_PAGE_WORKFLOW_ID ? pageRetry(deps, runId, rowRevision) : undefined;
  if (proof === undefined) return panel;
  return { ...panel, detail: withPageRetry(panel.detail, proof), sections: panel.sections.map(section => withFailureRetry(section, proof)) };
}

function localPanelDeps(deps: RunDetailQueryDeps, runId: string) {
  if (deps.canonical?.verifyOcrRerunPdf === undefined || deps.authority.getRun(runId)?.envelope.workflow !== OCR_PAGE_WORKFLOW_ID) return deps;
  const { verifyOcrRerunPdf: _verify, ...canonical } = deps.canonical;
  return { ...deps, canonical };
}

export async function readPanel(
  build: BuildDetail,
  deps: RunDetailQueryDeps,
  runId: string,
  signal: AbortSignal,
): Promise<AvailablePanel> {
  if (hasRunDetailReadLane(deps)) {
    const captures = await readRunCaptureAvailability(deps, runId, signal);
    signal.throwIfAborted();
    const body = await requestRunRead(deps, { kind: "panel", runId, captures }, signal);
    if (body === undefined) throw new Error("run-read-lane-panel-body-missing");
    const panel = LanePanelSchema.parse(JSON.parse(body));
    if (panel.detail.runId !== runId) throw new LogIdentityRefusedError("run panel identity does not match the request");
    return completeLanePanel(deps, panel, signal);
  }
  const local = localPanelDeps(deps, runId);
  const detail = build(local, runId, await readRunCaptureAvailability(deps, runId, signal));
  signal.throwIfAborted();
  const logs = readWholePanelLogs(deps, runId, detail);
  const sections = await Promise.all(PANEL_SECTIONS
    .filter(name => detail.availableSections.includes(name) && (name !== "captures" || detail.captures?.state === "available"))
    .map(name => readRunSection(local, runId, name, { signal })));
  signal.throwIfAborted();
  return completePanel(deps, { state: "available", detail, logs, sections });
}
