import { z } from "zod";
import type { AnyCommitTaskContract, AnyPrepareTaskContract, SubjectBindingSpec } from "../../../../models/task/task-contract.js";
import {
  IsoInstantSchema,
  LeaseIdSchema,
  PageStateIdSchema,
  WriteBindingProofIdSchema,
} from "../../../../rules/identity/ids.js";
import { normalizeSubjectIdentifier, readInputPath, subjectBindingDigest } from "../../../../rules/write-safety/subject-binding.js";
import { SubjectEvidenceSchema, SubjectProofSchema, UnscopedBindingProofSchema, WriteBindingProofSchema, type WriteBindingProof } from "../../../../rules/write-safety/write-safety.js";
import type { AnyTask, BrowserDriver } from "../../../../workflow-kit/task.js";
import type { WriteSequencerContext } from "../../execution/run-execution-write.js";
import { invokeBoundedTask, raceAbortable, RunnableTaskSchema, taskCtx, type BoundedTaskDeps } from "../bounded-task.js";
import type { createTransactionTaskSteps } from "./transaction-task-steps.js";
import type { WriteSequencerDependencies } from "./write-sequencer-ports.js";

type SubjectObservationPorts = Pick<WriteSequencerDependencies, "clock" | "ids">;
type PersonSubject = Extract<SubjectBindingSpec, { kind: "person" }>;
type SubjectObservationInput = Readonly<{
  driver: BrowserDriver;
  subject: SubjectBindingSpec;
  commitContract: AnyCommitTaskContract;
  commitInput: unknown;
  context: WriteSequencerContext;
  leaseId: string;
  stagedPageState: string;
  afterPrepareSpanPath: string;
}>;

function displaySuffixOf(normalized: string): string {
  const raw = normalized.slice(-4).replaceAll(/[^A-Za-z0-9*@._-]/gu, "*");
  return raw.length >= 2 ? raw : `${raw}**`.slice(0, 2);
}

async function readObservedSubject(input: SubjectObservationInput, subject: PersonSubject): Promise<unknown> {
  const { commitContract, context } = input;
  const reader: unknown = Reflect.get(input.driver, "read");
  if (typeof reader !== "function") {
    throw new Error(
      `${commitContract.id}: the ${input.driver.system} driver exposes no semantic read() for subject `
      + `observation ${subject.observe}; refusing to fence without a fresh observation`,
    );
  }
  try {
    return await raceAbortable(
      Promise.resolve().then((): Promise<unknown> => {
        const result: unknown = Reflect.apply(reader, input.driver, [subject.observe]);
        return Promise.resolve(result);
      }),
      context.signal,
      `${commitContract.id} subject observation`,
    );
  } catch {
    throw new Error(
      `${commitContract.id}: subject observation ${subject.observe} failed on the staged page — `
      + "zero fence, zero click; inspect the bound observation and driver diagnostics",
    );
  }
}

async function matchStagedSubject(input: SubjectObservationInput, subject: PersonSubject) {
  const { commitContract } = input;
  const expectedRaw = readInputPath(input.commitInput, subject.expected.fromInput, commitContract.id);
  const expectedNormalized = normalizeSubjectIdentifier(subject.expected.identity, expectedRaw, commitContract.id);
  const observedRaw = await readObservedSubject(input, subject);
  const observedText = z.string().min(1).parse(observedRaw);
  const observedNormalized = normalizeSubjectIdentifier(subject.expected.identity, observedText, commitContract.id);
  const identifierKind = subject.expected.identity === "name" ? "email" : "eid";
  const expectedEvidence = SubjectEvidenceSchema.parse({
    kind: "person",
    identifierKind: identifierKind === "eid" ? "eid" : "email",
    bindingDigest: subjectBindingDigest(subject.expected.identity, expectedNormalized),
    displaySuffix: displaySuffixOf(expectedNormalized),
  });
  const observedEvidence = SubjectEvidenceSchema.parse({
    kind: "person",
    identifierKind: identifierKind === "eid" ? "eid" : "email",
    bindingDigest: subjectBindingDigest(subject.expected.identity, observedNormalized),
    displaySuffix: displaySuffixOf(observedNormalized),
  });
  if (expectedNormalized !== observedNormalized) {
    throw new Error(
      `${commitContract.id}: staged-page subject does not match commit-input subject — subject mismatch, `
      + "zero fence, zero click; reopen the target and verify the run's subject binding",
    );
  }
  return { expected: expectedEvidence, observed: observedEvidence };
}

export async function observeStagedSubject(
  deps: SubjectObservationPorts,
  input: SubjectObservationInput,
): Promise<WriteBindingProof> {
  const { subject, commitContract, context } = input;
  const envelope = context.run.envelope;
  const observedAt = IsoInstantSchema.parse(deps.clock.now().toISOString());
  const base = {
    version: 1,
    proofId: WriteBindingProofIdSchema.parse(deps.ids.uuid()),
    runId: envelope.runId,
    attempt: envelope.attempt,
    leaseId: LeaseIdSchema.parse(input.leaseId),
    taskId: commitContract.id,
    pageStateId: PageStateIdSchema.parse(input.stagedPageState),
    observedAt,
    afterPrepareSpanPath: input.afterPrepareSpanPath,
  };
  if (subject.kind === "none") {
    if (subject.reviewedReasonId === undefined) {
      throw new Error(`${commitContract.id} unscoped commit carries no reviewed reason; refusing to fence`);
    }
    return WriteBindingProofSchema.parse(UnscopedBindingProofSchema.parse({
      ...base,
      kind: "unscoped",
      reviewedReasonId: subject.reviewedReasonId,
    }));
  }
  if (subject.kind === "artifact") {
    throw new Error(
      `${commitContract.id}: artifact subject binding lands with the first artifact commit store; `
      + "refusing to fence without a verified observation arm",
    );
  }
  const evidence = await matchStagedSubject(input, subject);
  return WriteBindingProofSchema.parse(SubjectProofSchema.parse({
    ...base,
    kind: "subject-match",
    observationId: subject.observe,
    ...evidence,
    match: "match",
  }));
}

function stagedPageStateOf(prepareOutput: unknown, prepareContract: AnyPrepareTaskContract): string {
  if (prepareOutput === null || typeof prepareOutput !== "object"
    || !Object.hasOwn(prepareOutput, "stagedPageState")) {
    throw new Error(
      `${prepareContract.id}: prepare output carries no "stagedPageState" page-state identity; `
      + "the binding proof cannot name the exact staged page, so the transaction refuses to fence",
    );
  }
  return PageStateIdSchema.parse(Reflect.get(prepareOutput, "stagedPageState"));
}

type StageWritePageInput = Readonly<{
  context: WriteSequencerContext;
  driver: BrowserDriver;
  signal: AbortSignal;
  prepareTask: AnyTask;
  prepareInput: unknown;
  prepareContract: AnyPrepareTaskContract;
  captureInTask: () => Promise<void>;
  capturePrepared?: () => Promise<void>;
}>;

export async function stageWritePage(
  deps: BoundedTaskDeps,
  steps: Pick<ReturnType<typeof createTransactionTaskSteps>, "bufferTaskStep" | "preserveTaskFailure">,
  input: StageWritePageInput,
): Promise<{ prepareOutput: unknown; stagedPageState: string }> {
  const { context, driver, signal, prepareTask, prepareInput, prepareContract } = input;
  const prepareStep = steps.bufferTaskStep(context, "prepare");
  let prepareOutput: unknown;
  try {
    const { raw } = await invokeBoundedTask(
      deps,
      prepareContract.id,
      signal,
      { run: (innerSignal, recordData) => {
        const runImpl = RunnableTaskSchema.parse(prepareTask.impl.run);
        return runImpl({
          input: prepareInput,
          ctx: { ...taskCtx(prepareContract.id, innerSignal, recordData, prepareStep.log), driver,
            captureScreenshot: input.captureInTask },
        });
      },
      onRecord: batch => prepareStep.observe(prepareContract.id, batch) },
    );
    if (input.capturePrepared !== undefined) await input.capturePrepared();
    prepareOutput = prepareContract.output.parse(raw);
  } catch (error) {
    throw steps.preserveTaskFailure(context, "prepare", error, prepareStep.finish);
  }
  prepareStep.finish("done");
  return { prepareOutput, stagedPageState: stagedPageStateOf(prepareOutput, prepareContract) };
}
