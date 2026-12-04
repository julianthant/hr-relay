import { z } from "zod";
import type { AnyCommitTaskContract, AnyPrepareTaskContract, SubjectBindingSpec } from "../../../../models/task/task-contract.js";
import {
  FingerprintSchema,
  IsoInstantSchema,
  LeaseIdSchema,
  PageStateIdSchema,
  WriteBindingProofIdSchema,
  type Fingerprint,
} from "../../../../rules/identity/ids.js";
import { sha256Hex } from "../../../../rules/validation/sha256.js";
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

function readInputPath(value: unknown, path: string, owner: string): string {
  let current: unknown = value;
  for (const segment of path.split(".")) {
    if (current === null || typeof current !== "object" || !Object.hasOwn(current, segment)) {
      throw new Error(`${owner}: commit input has no value at subject path "${path}"`);
    }
    current = Reflect.get(current, segment);
  }
  return z.string().min(1).parse(current);
}

// Normalize EID and name only by their declared match rules; combined eid-and-name has no supported contract.
function normalizeSubjectIdentifier(
  identity: "eid" | "name" | "eid-and-name",
  raw: string,
  owner: string,
): string {
  if (identity === "eid") {
    const normalized = raw.replaceAll(/\s+/gu, "");
    if (!/^\d{6,10}$/.test(normalized)) {
      throw new Error(`${owner}: subject identifier does not normalize to an EID (6–10 digits)`);
    }
    return normalized;
  }
  if (identity === "name") {
    const normalized = raw.trim().toLowerCase().replaceAll(/\s+/gu, " ");
    if (normalized.length === 0) throw new Error(`${owner}: subject name is empty after normalization`);
    return normalized;
  }
  throw new Error(
    `${owner}: eid-and-name subject matching has no registered value format yet; `
    + "it lands with its first real contract rather than a guessed combination",
  );
}

function subjectBindingDigest(identifierKind: string, normalized: string): Fingerprint {
  return FingerprintSchema.parse(sha256Hex(`hrauto:subject-binding:v1\0${identifierKind}\0${normalized}`));
}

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
    // Subject-read exceptions can contain protected values; retain the named refusal.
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

/** Beat ③ — kernel-owned fresh subject observation on the staged page. */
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

/** The staged page-state identity the binding proof binds. */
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
      (innerSignal, recordData) => {
        const runImpl = RunnableTaskSchema.parse(prepareTask.impl.run);
        return runImpl({
          input: prepareInput,
          ctx: { ...taskCtx(prepareContract.id, innerSignal, recordData, prepareStep.log), driver,
            captureScreenshot: input.captureInTask },
        });
      },
      batch => prepareStep.observe(prepareContract.id, batch),
    );
    if (input.capturePrepared !== undefined) await input.capturePrepared();
    prepareOutput = prepareContract.output.parse(raw);
  } catch (error) {
    throw steps.preserveTaskFailure(context, "prepare", error, prepareStep.finish);
  }
  prepareStep.finish("done");
  return { prepareOutput, stagedPageState: stagedPageStateOf(prepareOutput, prepareContract) };
}
