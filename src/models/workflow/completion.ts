import { z } from "zod";
import { ItemIdSchema, PredicateIdSchema, WorkflowIdSchema, type ItemId } from "../../rules/identity/ids.js";
import type { AnyWorkflowRef } from "./graph.js";
import {
  ApprovedDocumentSchema, CompletionProgramSampleSchema, type CompletionProgramSample,
  type PreviewRecord, type ApprovedDocument, type MemberPlanEntry,
  type ExtractedFieldSchema, type ApprovedDocumentSeedSchema, type ApproveContextSchema,
} from "./completion-values.js";

export type ExtractedField = z.infer<typeof ExtractedFieldSchema>;
export type ApprovedDocumentSeed = z.infer<typeof ApprovedDocumentSeedSchema>;
export type ApproveContext = z.infer<typeof ApproveContextSchema>;

export {
  ExtractedFieldSchema, PreviewRecordSchema, type PreviewRecord,
  ApproveContextSchema, ApprovedDocumentSeedSchema,
  ApprovedDocumentSchema, type ApprovedDocument, MemberPlanEntrySchema, type MemberPlanEntry,
  CompletionProgramSampleSchema, type CompletionProgramSample,
} from "./completion-values.js";

export interface NamedPredicate {
  readonly id: z.infer<typeof PredicateIdSchema>;
  readonly test: (record: PreviewRecord) => boolean;
}

const FACTORY_SEALED_PREDICATES = new WeakSet<object>();

export function definePredicate(
  id: z.input<typeof PredicateIdSchema>,
  test: (record: PreviewRecord) => boolean,
): NamedPredicate {
  const predicate: NamedPredicate = Object.freeze({ id: PredicateIdSchema.parse(id), test });
  FACTORY_SEALED_PREDICATES.add(predicate);
  return predicate;
}

function assertFactorySealedPredicate(value: NamedPredicate, owner: string): void {
  if (!FACTORY_SEALED_PREDICATES.has(value)) {
    throw new Error(`${owner} eligibility must be the exact predicate returned by definePredicate`);
  }
}

export const CompletionModeSchema = z.enum(["staged-fanout", "complete-then-enqueue"]);
export type CompletionMode = z.infer<typeof CompletionModeSchema>;
export const CompletionGateSchema = z.literal("approval");
export type CompletionGate = z.infer<typeof CompletionGateSchema>;

export interface PerRecordStage<Target extends AnyWorkflowRef> {
  readonly per: "record";
  readonly to: Target;
  readonly derive: (record: PreviewRecord, context: ApproveContext) => z.input<Target["input"]>;
  readonly eligible?: NamedPredicate;
  readonly deriveItemId: (record: PreviewRecord, context: ApproveContext) => ItemId;
}

export interface PerDocumentStage<Target extends AnyWorkflowRef> {
  readonly per: "document";
  readonly to: Target;
  readonly derive: (document: ApprovedDocument) => z.input<Target["input"]>;
  readonly deriveItemId: (document: ApprovedDocument) => ItemId;
}

export type AnyFanOutStage = PerRecordStage<AnyWorkflowRef> | PerDocumentStage<AnyWorkflowRef>;
export type FanOutStages = readonly [PerRecordStage<AnyWorkflowRef>, ...AnyFanOutStage[]];

export interface StagedFanOut<Stages extends FanOutStages> {
  readonly mode: "staged-fanout";
  readonly gate: CompletionGate;
  readonly stages: Stages;
}

export interface CompleteThenEnqueue<Target extends AnyWorkflowRef> {
  readonly mode: "complete-then-enqueue";
  readonly then: Readonly<{
    per: "person";
    to: Target;
    derive: (plan: MemberPlanEntry) => z.input<Target["input"]>;
    displayFailures: true;
  }>;
}

export type CompletionProgram =
  | StagedFanOut<FanOutStages>
  | CompleteThenEnqueue<AnyWorkflowRef>;

const COMPLETION_REVEAL: unique symbol = Symbol("completion-program-reveal");
export type CompletionRevealKey = typeof COMPLETION_REVEAL;

export interface SealedCompletionProgram<Program extends CompletionProgram> {
  readonly kind: "sealed-completion-program";
  readonly mode: Program["mode"];
  readonly gate: CompletionGate | "none";
  readonly reveal: (key: CompletionRevealKey) => Program;
}

export function revealCompletionProgram<Program extends CompletionProgram>(
  sealed: SealedCompletionProgram<Program>,
): Program {
  return sealed.reveal(COMPLETION_REVEAL);
}

function assertWorkflowRef(target: AnyWorkflowRef, owner: string): void {
  WorkflowIdSchema.parse(target.id);
  if (!(target.input instanceof z.ZodType) || !(target.result instanceof z.ZodType)) {
    throw new Error(`${owner} target ${target.id} must retain its concrete input and result schemas`);
  }
}

function stableItemId(derive: () => ItemId, owner: string): ItemId {
  const first = ItemIdSchema.parse(derive());
  const second = ItemIdSchema.parse(derive());
  if (first !== second) {
    throw new Error(`${owner} deriveItemId is not stable: produced ${first} then ${second}`);
  }
  return first;
}

function proveStagedFanOut(
  program: StagedFanOut<FanOutStages>,
  sample: Extract<CompletionProgramSample, { mode: "staged-fanout" }>,
): void {
  if (program.gate !== "approval") throw new Error("a staged fan-out resolves the approval gate");
  if (program.stages[0].per !== "record") {
    throw new Error("a staged fan-out must open with a per-record stage");
  }
  const documentStages = program.stages.filter((stage) => stage.per === "document");
  if (documentStages.length > 1) {
    throw new Error("a staged fan-out declares at most one per-document stage");
  }
  let enqueued: readonly ItemId[] = [];
  for (const [index, stage] of program.stages.entries()) {
    const owner = `completion stage ${index} (${stage.per})`;
    assertWorkflowRef(stage.to, owner);
    if (stage.per === "record") {
      if (stage.eligible !== undefined) assertFactorySealedPredicate(stage.eligible, owner);
      const admitted = stage.eligible === undefined || stage.eligible.test(sample.record);
      if (!admitted) {
        enqueued = [];
        continue;
      }
      stage.to.input.parse(stage.derive(sample.record, sample.context));
      enqueued = [stableItemId(() => stage.deriveItemId(sample.record, sample.context), owner)];
      continue;
    }
    const document = ApprovedDocumentSchema.parse({ ...sample.document, perRecordItemIds: enqueued });
    stage.to.input.parse(stage.derive(document));
    enqueued = [stableItemId(() => stage.deriveItemId(document), owner)];
  }
}

function proveCompleteThenEnqueue(
  program: CompleteThenEnqueue<AnyWorkflowRef>,
  sample: Extract<CompletionProgramSample, { mode: "complete-then-enqueue" }>,
): void {
  const owner = "completion then-stage (person)";
  if (program.then.per !== "person") throw new Error(`${owner} must fan out per person`);
  if (program.then.displayFailures !== true) {
    throw new Error(`${owner} must declare displayFailures: unsearchable pages are display-only rows`);
  }
  assertWorkflowRef(program.then.to, owner);
  program.then.to.input.parse(program.then.derive(sample.plan));
}

export function defineCompletionProgram<const Program extends CompletionProgram>(
  program: Program,
  sampleInput: z.input<typeof CompletionProgramSampleSchema>,
): SealedCompletionProgram<Program> {
  const sample = CompletionProgramSampleSchema.parse(sampleInput);
  if (sample.mode !== program.mode) {
    throw new Error(`completion sample is for ${sample.mode} but the program is ${program.mode}`);
  }
  const runtime: CompletionProgram = program;
  if (runtime.mode === "staged-fanout" && sample.mode === "staged-fanout") {
    proveStagedFanOut(runtime, sample);
  } else if (runtime.mode === "complete-then-enqueue" && sample.mode === "complete-then-enqueue") {
    proveCompleteThenEnqueue(runtime, sample);
  }
  const gate = runtime.mode === "staged-fanout" ? runtime.gate : "none";
  return Object.freeze({
    kind: "sealed-completion-program",
    mode: program.mode,
    gate,
    reveal: (key: CompletionRevealKey): Program => {
      if (key !== COMPLETION_REVEAL) {
        throw new Error("a sealed completion program is readable only through revealCompletionProgram");
      }
      return program;
    },
  });
}

export const CompletionConsumptionSpecSchema = z.strictObject({
  memberShape: z.enum(["operation-member", "natural"]),
  suppress: z.array(z.enum(["document"])).optional(),
});
export type CompletionConsumptionSpec = z.infer<typeof CompletionConsumptionSpecSchema>;

export const CoordinatorPolicySchema = z.enum(["display", "task"]);
export type CoordinatorPolicy = z.infer<typeof CoordinatorPolicySchema>;
