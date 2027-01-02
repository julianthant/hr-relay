import { buildRunWorkbookSection } from "../../../../src/backend/runs/workbooks.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ReadOcrResult } from "../../../../src/models/workflows/ocr/read-result.js";
import { assertMismatchedRunRefusesRowChoices } from "./mismatched-row-choice.js";
import { rerunAfterWorksheetChoice } from "./worksheet-choice-continuation.js";
import type { BoundProfileStorageFixture } from "../admission-fixture.js";
import { createRunExecutorTestWorld } from "./run-executor-world.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import { ReadManualOcrReading } from "../../../../src/models/workflows/ocr-page/read-manual-reading.js";
import { OcrPageWorkflowInputSchema } from "../../../../src/models/workflows/ocr-page/input.js";

import { prepareReview, type Review, type ReviewOptions } from "./ocr-review-runtime.js";
import { adoptedReview, startReview, reviewCommands } from "./ocr-review-input.js";
export type { OcrFixtureStartSteps } from "./ocr-review-runtime.js";

type Started = Awaited<ReturnType<typeof startReview>>;
type Result = Awaited<ReturnType<Review["canonical"]["execute"]>>;

function executionSteps({ database, canonical, root, ocrRoot, options }: Review, current: () => RunRecord, signal: AbortSignal) {
  const lookupAdmitted = () => database.authority.dependencies.groups(current().envelope.runId)
    .some(({ group }) => group.invocation.nodeId === "lookup-identities");
  const executeToLookup = async () => {
    assert.equal(options.parent, undefined);
    const outcomes: Awaited<ReturnType<typeof canonical.execute>>["outcomes"] = [];
    while (!lookupAdmitted()) {
      const next = await canonical.step(current(), signal);
      outcomes.push(next.outcome);
      if (!lookupAdmitted()) {
        const failure = next.outcome.state === "failed" ? database.authority.failures.get(next.outcome.failureId) : undefined;
        const expectedPageFailure = next.run.envelope.workflow === "ocr-page" && failure?.nodeId === "manual-reading"
          && failure.taskId === ReadManualOcrReading.id && failure.code === "INCONSISTENT_INPUTS"
          && options.manualPageFailure?.(OcrPageWorkflowInputSchema.parse(next.run.input.parsed.value).page.sourcePage) === true;
        assert.ok(next.outcome.state === "done" || next.outcome.state === "yielded-delegation" || expectedPageFailure,
          `OCR stopped before native lookup admission: ${JSON.stringify({ state: next.outcome.state, workflow: next.run.envelope.workflow, code: failure?.code, summary: failure?.summary })}`);
      }
    }
    return { run: database.authority.runs.get(current().envelope.runId), outcomes };
  };

  const executeToPages = async () => {
    const outcomes: Awaited<ReturnType<typeof canonical.execute>>["outcomes"] = [];
    const pagesQueued = () => {
      const ocrRun = root === ocrRoot ? current() : database.authority.runs.listChildren(current().envelope.runId)
        .find(child => child.envelope.workflow === "ocr");
      return ocrRun !== undefined && database.authority.runs.listChildren(ocrRun.envelope.runId)
        .some(child => child.envelope.workflow === "ocr-page" && child.lifecycle.state === "queued");
    };
    while (!pagesQueued()) outcomes.push((await canonical.step(current(), signal)).outcome);
    return { run: database.authority.runs.get(current().envelope.runId), outcomes };
  };
  return { lookupAdmitted, executeToLookup, executeToPages };
}

type RowChoice = NonNullable<ReturnType<typeof buildRunWorkbookSection>["referenceChoices"]>[number];
type RowCandidates = Extract<RowChoice["resolution"], { state: "available" }>["candidates"];
type RowCommand = Readonly<{ payload: Readonly<{ rowId: string }> }>;

function assertUnusableNameRefused(kernel: Review["canonical"]["kernel"], candidates: RowCandidates, command: RowCommand) {
  const unusable = candidates.find(candidate => candidate.sheetId === "people");
  assert.ok(unusable?.referenceDigest !== undefined && unusable.workbookVersion !== undefined);
  const refused = kernel.execute({ ...command, commandId: randomUUID(), payload: {
    referenceDigest: unusable.referenceDigest, workbookVersion: unusable.workbookVersion, sheetId: unusable.sheetId, rowId: unusable.rowId,
  } });
  assert.ok(refused.state === "rejected" && refused.code === "invalid-state", JSON.stringify(refused));
  assert.match(refused.message, /name cells are invalid/u);
}

function chooseRemainingRows(kernel: Review["canonical"]["kernel"], choices: readonly RowChoice[], command: RowCommand) {
  for (const { resolution } of choices) {
    assert.ok(resolution.state === "available");
    const next = kernel.execute({ ...command, commandId: randomUUID(), target: resolution.target, payload: { ...command.payload, rowId: "person-1" } });
    assert.equal(next.state, "applied", JSON.stringify(next));
  }
}

async function resolveWorksheet({ database, clock, canonical, options, root }: Review,
  parentRun: RunRecord, result: Result, signal: AbortSignal) {
  let worksheetContinuation: ReturnType<typeof rerunAfterWorksheetChoice> | undefined;
  if (options.rosterSheets !== undefined && options.rosterSheets !== "agreeing") {
    const parked = result.run;
    assert.ok(parked?.lifecycle.state === "parked-gate" && parked.lifecycle.gateId === "worksheet-row-choice");
    assert.deepEqual(database.authority.runs.listChildren(parked.envelope.runId), []);
    const [choice, ...others] = buildRunWorkbookSection(database.authority, parked).referenceChoices ?? [];
    assert.ok(choice?.resolution.state === "available");
    if (options.rosterSheets === "two-conflicts") assertMismatchedRunRefusesRowChoices({ database, kernel: canonical.kernel, clock }, root.descriptor, parked);
    assert.deepEqual(choice.resolution.candidates.map(row => row.sheetId), ["people", "archive"]);
    const row = choice.resolution.candidates.find(row => row.sheetId === "archive");
    assert.ok(row?.referenceDigest !== undefined && row.workbookVersion !== undefined);
    const command = { commandId: randomUUID(), requestedAt: clock.now().toISOString(), requestedBy: "local-operator", source: "run-detail",
      family: "run", type: "resolve-workbook-reference-row", target: choice.resolution.target,
      payload: { referenceDigest: row.referenceDigest, workbookVersion: row.workbookVersion, sheetId: row.sheetId, rowId: row.rowId } } as const;
    assert.equal(canonical.kernel.execute({ ...command, commandId: randomUUID(), payload: { ...command.payload, rowId: "person-1" } }).state, "rejected");
    if (options.rosterSheets === "unusable-name") assertUnusableNameRefused(canonical.kernel, choice.resolution.candidates, command);
    const applied = canonical.kernel.execute(command);
    assert.equal(applied.state, "applied", JSON.stringify(applied));
    chooseRemainingRows(canonical.kernel, others, command);
    if (options.rerunAfterRosterChoice === true) {
      worksheetContinuation = rerunAfterWorksheetChoice({ database, clock, canonical }, root.descriptor, parked);
      parentRun = worksheetContinuation.rerun;
    }
    result = await canonical.execute(parentRun, signal);
  }
  return { result, parentRun, worksheetContinuation };
}

function assertFailures({ database, options, drivers }: Review, result: Result, { manifest }: Started) {
  const { failedPage, failedSigner } = drivers;
  const failures = result.outcomes.filter(outcome => outcome.state === "failed").map(outcome => {
    const failure = database.authority.failures.get(outcome.failureId); assert.ok(failure);
    return { nodeId: failure.nodeId, taskId: failure.taskId, code: failure.code, summary: failure.summary,
      causes: failure.causeChain.map(cause => cause.code),
      frames: [...(failure.debug?.stack ?? "").matchAll(/(?:src|tests)\/[A-Za-z0-9_./-]+\.ts:\d+:\d+/gu)]
        .map(match => match[0]).slice(0, 8) };
  });
  if (options.manualPageFailure !== undefined) {
    assert.deepEqual(failures.map(({ nodeId,taskId,code }) => ({ nodeId,taskId,code })),
      manifest.pages.filter(page => options.manualPageFailure?.(page.sourcePage) === true)
        .map(() => ({ nodeId: "manual-reading", taskId: ReadManualOcrReading.id, code: "INCONSISTENT_INPUTS" })));
  } else {
    const pageCode = options.earlierWriteIntentId === undefined ? "INCONSISTENT_INPUTS" : "EARLIER_SAVE_UNRESOLVED";
    assert.deepEqual(failures.filter(failure => !((failedPage && failure.nodeId === "manual-reading" && failure.code === pageCode)
      || (failedSigner && failure.nodeId === "lookup-source" && failure.code === (options.signerLookup?.failureCode ?? "I9_LOOKUP_FAILED")))), [],
      `OCR fixture execution failed: ${JSON.stringify(failures)}`);
    assert.equal(failures.length, Number(failedPage) + Number(failedSigner));
  }
}

function reviewLifecycle({ database, root, ocrRoot }: Review, run: RunRecord, result: Result) {
  return root === ocrRoot ? result.run?.lifecycle : database.authority.runs.get(run.envelope.runId)?.lifecycle;
}

function assertReview(context: Review, run: RunRecord, result: Result, lookupAdmitted: () => boolean) {
  const { options, coordinator, drivers: { failedPage } } = context;
  const lifecycle = reviewLifecycle(context, run, result);
  assert.ok(options.pauseAtLookup === true ? lookupAdmitted() && (lifecycle?.state === "queued" || lifecycle?.state === "parked-gate")
    : failedPage && options.stopAfterPageFailure === true ? lifecycle?.state === "queued"
    : (options.release === true || coordinator !== undefined) ? lifecycle?.state === "parked-gate"
    : lifecycle?.state === "terminal" && lifecycle.outcome === "done",
  `OCR fixture stopped before review: ${JSON.stringify(result.outcomes.map(outcome => ({ state: outcome.state })))}`);
}

async function executeReview(context: Review, started: Started) {
  const { options, canonical, database, root, ocrRoot, drivers, actorId } = context;
  let { parentRun } = started;
  const signal = new AbortController().signal;
  const { lookupAdmitted, executeToLookup, executeToPages } = executionSteps(context, () => parentRun, signal);
  const initial = options.holdPages === true ? await executeToPages() : options.pauseAtLookup === true
    ? await executeToLookup() : await canonical.execute(parentRun, signal);
  const resolved = await resolveWorksheet(context, parentRun, initial, signal);
  parentRun = resolved.parentRun;
  let { result } = resolved;
  const { failedPage, failedSigner } = drivers;
  if ((failedPage || failedSigner) && options.stopAfterPageFailure !== true && result.run?.lifecycle.state === "queued") {
    const continued = await canonical.execute(parentRun, new AbortController().signal);
    result = { ...continued, outcomes: [...result.outcomes, ...continued.outcomes] };
  }
  const run = root === ocrRoot ? parentRun
    : database.authority.runs.listChildren(parentRun.envelope.runId).find(child => child.envelope.workflow === "ocr");
  assert.ok(run);
  if (actorId === "local-operator" && options.holdPages !== true) {
    assertFailures(context, result, started);
    assertReview(context, run, result, lookupAdmitted);
  }
  return { ...started, run, result, parentRun, worksheetContinuation: resolved.worksheetContinuation };
}

export function createOcrReviewWorld(profileFixture?: () => Promise<BoundProfileStorageFixture>) {
  const world = profileFixture === undefined ? createRunExecutorTestWorld() : createRunExecutorTestWorld(profileFixture);
  return {
    cleanup: world.cleanup,
    async fixture(options: ReviewOptions = {}) {
      const context = await prepareReview(world, options);
      const { harness, database, path, clock, admission, artifacts, artifactReader, sources, canonical,
        root, resolve, stores, drivers: { signerReads, pageReads }, ocrCalls } = context;
      const review = options.adoptExisting === true ? adoptedReview(context) : await executeReview(context, await startReview(context));
      const { run, parentRun, result, worksheetContinuation, reading, corrected, pageBytes, readings } = review;
      const { command, approval } = reviewCommands(context, run, readings);
      return { harness, database, path, clock, admission,
        ...("workbookReferences" in review ? { workbookReferences: review.workbookReferences } : {}),
        artifacts, artifactReader, sources, canonical, run, parentRun, result, approval, worksheetContinuation,
        reading, corrected, pageBytes, command, root, resolve, stores, signerReads, pageReads, ocrCalls, readResult: () => {
          const checkpoint = database.authority.runCheckpoints.listByAttempt(run.envelope.workflow, run.envelope.itemId,
            "read-result", run.envelope.attempt).at(-1); assert.ok(checkpoint);
          return ReadOcrResult.output.parse(checkpoint.output.value);
        } };
    },
  };
}
