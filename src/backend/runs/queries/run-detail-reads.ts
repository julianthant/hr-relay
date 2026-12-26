import { RunIdSchema } from "../../../rules/identity/ids.js";
import { readStoredRunWorkflow } from "./stored-run-read.js";
import { readRunCaptureAvailability } from "./run-captures.js";
import { LogIdentityRefusedError, SectionUnavailableError } from "../commands/refusals.js";
import type { RunDetailQueryDeps } from "./run-detail-types.js";
import type { RunPanel } from "../../../models/dashboard/subscription.js";
import { requireTrustRun } from "../trust/run-reader.js";
import { projectCommittedRunNotes } from "./run-logs.js";
import type { TimelineEventRecord } from "../../../models/events/timeline.js";
import { buildRunSection, readRunSection } from "./run-sections.js";
import { RunPanelBatchIdsSchema, RunPanelBatchSchema } from "../../../models/dashboard/run-panel-batch.js";
import { withOperationProof } from "../../storage/configuration/credential-safe-file.js";
import { hasRunDetailReadLane, LanePanelSchema, LanePanelsSchema, PANEL_SECTIONS, readWholePanelLogs, requestRunRead } from "./run-detail/read-lane.js";
import { RunDetailSectionSchema } from "../../../models/dashboard/primitives.js";

import { standaloneOcrPageRoot } from "../lifecycle/standalone-ocr-page-replay.js";

type BuildDetail = typeof import("./run-detail.js").buildRunDetail;

export function needsPageProof(deps: RunDetailQueryDeps, runId: string) {
  const canonical = deps.canonical;
  if (canonical?.verifyOcrRerunPdf === undefined) return false;
  const { runs } = canonical.database.authority;
  const page = runs.get(runId);
  return page?.envelope.workflow === "ocr-page" && page.lifecycle.state === "terminal" && page.lifecycle.outcome === "failed"
    && standaloneOcrPageRoot(runs, page) !== undefined;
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
  const body = section === "captures" || section === "failure" && needsPageProof(deps, runId) ? undefined : await requestRunRead(deps, {
    kind: "section", runId, section, ...(cursor === undefined ? {} : { cursor }),
  }, signal, tab);
  return body ?? JSON.stringify(await readRunSection(deps, runId, section, { cursorInput: cursor, signal }));
}

export function readCommittedRunNotes(deps: Pick<RunDetailQueryDeps, "runReader" | "canonical" | "descriptors">, runId: string, notes: readonly TimelineEventRecord[]) {
  const run = requireTrustRun(deps.runReader, runId);
  return projectCommittedRunNotes(run, readStoredRunWorkflow(deps, run), notes, id => {
    const parent = deps.runReader?.read(id);
    return parent?.state === "present" ? parent.run : undefined;
  });
}

export async function readPanels(build: BuildDetail, deps: RunDetailQueryDeps, ids: readonly string[],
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
  for (const panel of panels) available.push(await completeLanePanel(build, deps, panel, signal));
  return RunPanelBatchSchema.parse(available);
}

async function completeLanePanel(build: BuildDetail, deps: RunDetailQueryDeps, panel: ReturnType<typeof LanePanelSchema.parse>, signal: AbortSignal): Promise<Extract<RunPanel, { state: "available" }>> {
  signal.throwIfAborted();
  const { runId, header, captures } = panel.detail;
  if (header.workflowId === "ocr-page" && needsPageProof(deps, runId)) {
    panel = { ...panel, detail: build(deps, runId, captures), sections: panel.sections.map(section =>
      section.section === "failure" ? buildRunSection(deps, runId, "failure") : section) };
  }
  const sections = panel.detail.captures?.state === "available"
    ? [await readRunSection(deps, panel.detail.runId, "captures", { signal }), ...panel.sections] : panel.sections;
  signal.throwIfAborted();
  return { ...panel, state: "available", sections };
}

export async function readPanel(
  build: BuildDetail,
  deps: RunDetailQueryDeps,
  runId: string,
  signal: AbortSignal,
): Promise<Extract<RunPanel, { state: "available" }>> {
  if (hasRunDetailReadLane(deps)) {
    const captures = await readRunCaptureAvailability(deps, runId, signal);
    signal.throwIfAborted();
    const body = await requestRunRead(deps, { kind: "panel", runId, captures }, signal);
    if (body === undefined) throw new Error("run-read-lane-panel-body-missing");
    const panel = LanePanelSchema.parse(JSON.parse(body));
    if (panel.detail.runId !== runId) throw new LogIdentityRefusedError("run panel identity does not match the request");
    return completeLanePanel(build, deps, panel, signal);
  }
  const detail = build(deps, runId, await readRunCaptureAvailability(deps, runId, signal));
  signal.throwIfAborted();
  const logs = readWholePanelLogs(deps, runId, detail);
  const sections = await Promise.all(PANEL_SECTIONS
    .filter(name => detail.availableSections.includes(name) && (name !== "captures" || detail.captures?.state === "available"))
    .map(name => readRunSection(deps, runId, name, { signal })));
  signal.throwIfAborted();
  return { state: "available", detail, logs, sections };
}
