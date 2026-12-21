import { randomUUID } from "node:crypto";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { z } from "zod";
import { OcrApprovedSnapshotSchema, ocrReviewDigest, ocrSnapshotDigest } from "../../../../../src/models/ocr/review.js";
import { OcrApprovalReferenceSchema } from "../../../../../src/models/workflows/ocr/result.js";
import { deriveSchemaHash } from "../../../../../src/models/validation/schema-bound-value.js";
import { RunDetailWireSchema } from "../../../../../src/models/dashboard/run-detail.js";
import { StartPlanWireSchema } from "../../../../../src/models/dashboard/start-plan.js";
import { CommandResultSchema } from "../../../../../src/rules/commands/commands.js";
import type { TestClock } from "../../../../../src/rules/time/clock.js";
import { appliedRunIds } from "../../../fixtures/operator-command-fixtures.js";
import { EMERGENCY_CONTACT_REVIEWED_ADDRESS, scriptedWorkflow, WORK_STUDY_SCRIPT, type RecordedWrite, type ScriptWorld, type ScriptedWorkflow } from "./scripted-workflows.js";
import { scriptStorage, startRuntime, type ExecutorDeps, type Runtime, type ScriptedOutcome } from "./scripted-runtime.js";
import { workbookReferences, type ScriptedReference } from "./scripted-references.js";

type ScriptedPosition =
  | Readonly<{ at: "step"; nodeId: string }>
  | Readonly<{ at: "settled"; outcome: ScriptedOutcome }>;

interface ScriptedRun {
  readonly runId: string;
  readonly position: ScriptedPosition;

  advance(delayMs?: number): Promise<ScriptedPosition>;

  fail(): Promise<ScriptedPosition>;

  parkWrite(): Promise<ScriptedPosition>;

  finish(): Promise<ScriptedOutcome>;
}

type SeededRequest = (path: string, body?: unknown) => Promise<unknown>;

export interface ScriptedExecutor {

  drive(runId: string): Promise<ScriptedRun>;

  writes(): readonly RecordedWrite[];

  reviewReference(): ScriptedReference;

  rosterReference(rows: readonly (readonly [string, string, string])[]): ScriptedReference;

  onboardingRosterReference(rows: readonly (readonly [string, string])[]): ScriptedReference;

  submission(script: ScriptedWorkflow, subject: string): Promise<Record<string, unknown>>;

  ocrApproval(rootRunId: string): Record<string, unknown>;

  correctOcrRecords(request: SeededRequest, now: string, rootRunId: string): Promise<void>;

  approveOcrReviews(request: SeededRequest, now: string, rootRunId: string): Promise<void>;

  i9Reference(): ScriptedReference;

  ocrRosterReference(): ScriptedReference;

  documentsDirectory(): string;
  close(): Promise<void>;
}

type Verdict = "pass" | "fail";
interface Driven {
  readonly runId: string;
  readonly script: ScriptedWorkflow;

  execId: string;
  release?: (verdict: Verdict) => void;
  arrive: (position: ScriptedPosition) => void;
  abort: (error: unknown) => void;

  ended?: Promise<void>;
  releaseAll: boolean;
  failing: boolean;
  loseAnswer: boolean;
}

function scriptWorld(deps: ExecutorDeps, storage: ReturnType<typeof scriptStorage>, active: () => Driven, recorded: RecordedWrite[]) {
  const { database, clock } = deps;
  const { sources, artifacts } = storage;
  const heldNode = (runId: string): string => {
    const run = database.authority.runs.get(runId);
    if (run?.lifecycle.state !== "running" || run.lifecycle.currentNodeId === undefined) {
      throw new Error(`scripted run ${runId} reached a step while ${run?.lifecycle.state ?? "absent"}`);
    }
    return run.lifecycle.currentNodeId;
  };

  const hold = async (): Promise<void> => {
    const current = active();
    await nextTurn();
    if (current.failing) throw new Error("the script failed this step");
    if (current.releaseAll) return;
    const verdict = await new Promise<Verdict>((resolve) => {
      current.release = resolve;
      current.arrive({ at: "step", nodeId: heldNode(current.execId) });
    });
    if (verdict === "fail") {
      current.failing = true;
      throw new Error("the script failed this step");
    }
  };
  const world: ScriptWorld = { clock, hold, record: write => { recorded.push(write); },
    uploadPdf: async bytes => (await sources.upload({ actorId: "local-operator", fileName: "source.pdf", mediaType: "application/pdf", bytes })).artifact,
    putImage: bytes => artifacts.put(bytes, { mediaType: "image/png" }),
    run: () => {
      const current = active();
      const executing = database.authority.runs.get(current.execId);
      if (executing === undefined) throw new Error(`scripted run ${current.execId} does not exist`);
      return { runId: current.execId, subject: current.script.subjectOf(executing.input.parsed.value, executing.envelope.workflow),
        heldNode: () => heldNode(current.execId), loseAnswer: () => current.loseAnswer };
    } };
  return { world, heldNode };
}

async function observeRun(current: Driven, execute: Runtime["execute"], clock: TestClock, releaseRun: () => void): Promise<ScriptedRun> {
  const { runId, script } = current;
  let position: ScriptedPosition | undefined;
  const next = (): Promise<ScriptedPosition> => new Promise((resolve, reject) => {
    current.arrive = (reached) => { position = reached; resolve(reached); };
    current.abort = reject;
  });
  const first = next();
  const outcome = Promise.resolve().then(() => execute(runId)).finally(releaseRun);
  current.ended = outcome.then(() => undefined, () => undefined);
  outcome.then((settled) => current.arrive({ at: "settled", outcome: settled }), (error: unknown) => current.abort(error));

  const answer = async (verdict: Verdict, heldAt?: string, decide?: () => void): Promise<ScriptedPosition> => {
    const release = current.release;
    if (position?.at !== "step" || release === undefined) throw new Error(`scripted run ${runId} holds no step to answer`);
    if (heldAt !== undefined && position.nodeId !== heldAt) throw new Error(`scripted run ${runId} is held at ${position.nodeId}, not ${heldAt}`);
    delete current.release;
    decide?.();
    const reached = next();
    release(verdict);
    return reached;
  };
  await first;
  return {
    runId,
    get position() {
      if (position === undefined) throw new Error(`scripted run ${runId} has not reached a position`);
      return position;
    },
    advance: (delayMs = 0) => answer("pass", undefined, () => { if (delayMs > 0) { clock.advanceWall(delayMs); clock.advanceMonotonic(delayMs); } }),
    fail: () => answer("fail"),
    parkWrite: () => answer("pass", script.writeNode, () => { current.loseAnswer = true; }),
    finish: async () => {
      current.releaseAll = true;
      current.release?.("pass");
      delete current.release;
      return outcome;
    },
  };
}

async function correctOcrRecords({ database }: ExecutorDeps, request: SeededRequest, now: string, rootRunId: string): Promise<void> {
  const root = database.authority.runs.get(rootRunId);
  if (root === undefined) throw new Error(`scripted run ${rootRunId} does not exist`);
  const script = scriptedWorkflow(root.envelope.workflow);
  const parked = database.authority.runs.listChildren(rootRunId).filter(child => child.envelope.workflow === "ocr" && child.lifecycle.state === "parked-gate");
  if (parked.length === 0) throw new Error(`scripted run ${rootRunId} has no OCR review parked at its gate`);
  for (const ocr of parked) {
    const ocrRunId = ocr.envelope.runId;
    for (const { recordId } of database.authority.ocrReviews.latest(ocrRunId)?.records ?? []) {
      const review = database.authority.ocrReviews.latest(ocrRunId);
      const record = review?.records.find(candidate => candidate.recordId === recordId);
      if (review === undefined || record === undefined) throw new Error(`scripted OCR record ${recordId} is gone`);
      const eid = script.assertedEid?.(Object.fromEntries(record.fields.answers.map(answer => [answer.path, answer.state === "read" ? answer.raw : undefined])));
      if (eid === undefined) throw new Error(`the script asserts no employee ID for OCR record ${recordId}`);
      const result = CommandResultSchema.parse(await request("/api/v1/commands", { ...operatorCommand(now), family: "ocr-review", type: "correct-ocr-record",
        target: { runId: ocrRunId, expectedRevision: review.revision }, payload: { recordId, fields: record.fields, assertedEid: eid,
          ...(script.module.descriptor.id === "emergency-contact" ? { contactAddress: EMERGENCY_CONTACT_REVIEWED_ADDRESS } : {}) } }));
      if (result.state !== "applied") throw new Error(`the scripted OCR correction was ${result.state}: ${JSON.stringify(result)}`);
    }
  }
}

function ocrCommands(deps: ExecutorDeps) {
  const { database, clock } = deps;
  const ocrApproval = (rootRunId: string, ocrRunId?: string): Record<string, unknown> => {
    const ocr = database.authority.runs.listChildren(rootRunId).find(child => child.envelope.workflow === "ocr" && (ocrRunId === undefined || child.envelope.runId === ocrRunId));
    const review = ocr === undefined ? undefined : database.authority.ocrReviews.latest(ocr.envelope.runId);
    if (ocr === undefined || review === undefined) throw new Error(`scripted run ${rootRunId} has no OCR review to approve`);
    const commandId = randomUUID();
    const snapshot = OcrApprovedSnapshotSchema.parse({ snapshotId: commandId, sourceRunId: ocr.envelope.runId, revision: review.revision,
      reviewDigest: ocrReviewDigest(review), selectedRecordIds: review.records.map(record => record.recordId), records: review.records,
      approvedBy: "local-operator", approvedAt: clock.now().toISOString() });
    return { commandId, requestedAt: clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard", family: "gate", type: "resolve-gate",
      target: { runId: ocr.envelope.runId, gateId: "approve-records", expectedVersion: ocr.version },
      payload: { result: { schemaHash: deriveSchemaHash(OcrApprovalReferenceSchema, "output"), value: { snapshotId: commandId, sourceRunId: ocr.envelope.runId,
        revision: review.revision, digest: ocrSnapshotDigest(snapshot) } },
      ocrApproval: { expectedRevision: review.revision, reviewDigest: ocrReviewDigest(review), selectedRecordIds: snapshot.selectedRecordIds } } };
  };

  const approveOcrReviews = async (request: SeededRequest, now: string, rootRunId: string): Promise<void> => {
    await correctOcrRecords(deps, request, now, rootRunId);
    const parked = database.authority.runs.listChildren(rootRunId).filter(child => child.envelope.workflow === "ocr" && child.lifecycle.state === "parked-gate");
    for (const ocr of parked) {
      const result = CommandResultSchema.parse(await request("/api/v1/commands", ocrApproval(rootRunId, ocr.envelope.runId)));
      if (result.state !== "applied") throw new Error(`the scripted OCR approval was ${result.state}: ${JSON.stringify(result)}`);
    }
  };

  return { ocrApproval, approveOcrReviews, correctOcrRecords: (request: SeededRequest, now: string, rootRunId: string) => correctOcrRecords(deps, request, now, rootRunId) };
}

export function createScriptedExecutor(deps: ExecutorDeps): ScriptedExecutor {
  const { database, clock, library } = deps;
  const recorded: RecordedWrite[] = [];
  let driven: Driven | undefined;

  const active = (): Driven => {
    if (driven === undefined) throw new Error("the scripted system was used outside a driven run");
    return driven;
  };
  const storage = scriptStorage(deps);
  const { documentsDirectory } = storage;
  const { world, heldNode } = scriptWorld(deps, storage, active, recorded);
  const runtimes = new Map<string, Promise<Runtime>>();
  async function drive(runId: string): Promise<ScriptedRun> {
    if (driven !== undefined) throw new Error(`scripted run ${driven.runId} is still being driven`);
    const stored = database.authority.runs.get(runId);
    if (stored === undefined) throw new Error(`scripted run ${runId} does not exist`);
    const script = scriptedWorkflow(stored.envelope.workflow);
    const current: Driven = { runId, script, execId: runId, releaseAll: false, failing: false, loseAnswer: false,
      arrive: () => undefined, abort: () => undefined };
    driven = current;
    const runtime = runtimes.get(script.module.descriptor.id) ?? startRuntime({ deps, storage, world, active, heldNode, recorded }, script);
    runtimes.set(script.module.descriptor.id, runtime);
    const { execute } = await runtime.catch((error: unknown) => { driven = undefined; throw error; });
    return observeRun(current, execute, clock, () => { driven = undefined; });
  }

  return {
    drive,
    ...workbookReferences(library),
    ...ocrCommands(deps),
    submission: async (script, subject) => script.prepare === undefined ? script.submission(subject) : script.prepare(world, subject),
    documentsDirectory: () => documentsDirectory,
    writes: () => Object.freeze([...recorded]),
    close: async () => {
      const held = driven;
      if (held !== undefined) {
        held.failing = true;
        held.release?.("fail");
        await held.ended;
      }
      for (const runtime of runtimes.values()) await (await runtime).close();
      if (held !== undefined) throw new Error(`scripted run ${held.runId} was left held at a step`);
    },
  };
}

export function seededRequestOver(baseUrl: string): SeededRequest {
  return async (path, body) => {
    const response = await fetch(new URL(path, baseUrl), body === undefined ? { headers: { connection: "close" } } : {
      method: "POST", headers: { origin: baseUrl, "content-type": "application/json", connection: "close" }, body: JSON.stringify(body) });
    const parsed: unknown = await response.json();
    if (!response.ok) throw new Error(`${path} answered ${String(response.status)}: ${JSON.stringify(parsed)}`);
    return parsed;
  };
}

const operatorCommand = (now: string) => ({ commandId: randomUUID(), requestedAt: now, requestedBy: "local-operator", source: "dashboard" });

export async function startScriptedRun(request: SeededRequest, now: string, eid: string, {
  reference, script = WORK_STUDY_SCRIPT, submission = script.submission(eid),
}: { reference?: ScriptedReference; script?: ScriptedWorkflow; submission?: Record<string, unknown> } = {}): Promise<string> {
  const descriptor = script.module.descriptor;
  const plan = StartPlanWireSchema.parse(await request("/api/v1/start-plans", { workflowId: descriptor.id,
    submissions: [submission], dryRun: false, selectedStepKeys: descriptor.timeline.map(step => step.key),
    ...(reference === undefined ? {} : { workbookReferences: [reference] }) }));
  if (plan.planned.length !== 1) throw new Error(`the scripted start plan was refused: ${JSON.stringify(plan.refused)}`);
  const result = CommandResultSchema.parse(await request("/api/v1/commands", { ...operatorCommand(now), family: "start", type: "start-run",
    target: { workflowId: descriptor.id, startPlanId: plan.startPlanId, expectedVersion: plan.expectedVersion }, payload: plan.fingerprints }));
  const runIds = appliedRunIds(result);
  const runId = runIds[0];
  if (runIds.length !== 1 || runId === undefined) throw new Error(`the scripted start applied ${String(runIds.length)} runs: ${JSON.stringify(result)}`);
  return runId;
}

export async function answerScriptedGate(request: SeededRequest, now: string, runId: string, { gateId, schema, value }: { gateId: string; schema: z.ZodType; value: unknown }): Promise<void> {
  const detail = RunDetailWireSchema.parse(await request(`/api/v1/runs/${runId}`));
  const result = CommandResultSchema.parse(await request("/api/v1/commands", { ...operatorCommand(now), family: "gate", type: "resolve-gate",
    target: { runId, gateId, expectedVersion: detail.rowRevision }, payload: { result: { schemaHash: deriveSchemaHash(schema, "output"), value: schema.parse(value) } } }));
  if (result.state !== "applied") throw new Error(`the scripted gate answer was ${result.state}: ${JSON.stringify(result)}`);
}
