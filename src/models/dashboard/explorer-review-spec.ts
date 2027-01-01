import { z } from "zod";
import { BrowserSystemIdSchema } from "../../rules/identity/ids.js";
import { ReviewDecisionInitialSchema, ReviewPickContentSchema, ReviewValueSchema } from "../workflow/review-spec.js";
import { TaskErrorCodeSchema } from "../task/task-contract.js";

const TextSchema = z.string().min(1);
const IdSchema = z.string().min(1);
export const ExplorerSpecConditionSchema = z.record(IdSchema, z.array(z.string()).min(1));
export const ExplorerSpecWhenSchema = z.array(ExplorerSpecConditionSchema).min(1);
const Gate = { when: ExplorerSpecWhenSchema.optional() };
export type ExplorerSpecGate = Readonly<{ when?: z.infer<typeof ExplorerSpecWhenSchema> }>;

export type ExplorerSpecValue = z.infer<typeof ReviewValueSchema>;
const SystemSchema = z.union([BrowserSystemIdSchema, z.literal("local")]);
const TextLineSchema = z.strictObject({ text: TextSchema, ...Gate });

export const ExplorerSpecOutcomeSchema = z.strictObject({ value: z.string(), label: TextSchema, then: TextSchema, stops: z.boolean(), ...Gate });
const BlockSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("card"), id: IdSchema, title: TextSchema, mode: z.enum(["fill", "read"]), ...Gate,
    rows: z.array(z.strictObject({ id: IdSchema, label: TextSchema, value: ReviewValueSchema.optional(), source: IdSchema, ...Gate })) }),
  z.strictObject({ kind: z.literal("click"), target: TextSchema, ...Gate }),
  z.strictObject({ kind: z.literal("starts"), workflowId: IdSchema, title: TextSchema, each: TextSchema, ...Gate }),
  ReviewPickContentSchema.extend({ kind: z.literal("pick"), ...Gate }),
  z.strictObject({ kind: z.literal("decision"), id: IdSchema, label: TextSchema, initial: ReviewDecisionInitialSchema, ...Gate,
    outcomes: z.array(ExplorerSpecOutcomeSchema).min(1) }),
]);

type Path = (string | number)[];
type Scope = ReadonlyMap<string, readonly string[]>;
type Issue = (path: Path, message: string) => void;
type Block = z.infer<typeof BlockSchema>;

function checkGate(gate: ExplorerSpecGate, path: Path, scope: Scope, issue: Issue): void {
  for (const [index, alternative] of (gate.when ?? []).entries()) {
    for (const [key, values] of Object.entries(alternative)) {
      const allowed = scope.get(key);
      const location = [...path, "when", index, key];
      if (allowed === undefined) issue(location, `gate names ${key}, which is no earlier option or decision`);
      else values.forEach(value => {
        if (!allowed.includes(value)) issue(location, `gate names ${key}=${value}, which it never holds`);
      });
    }
  }
}

const candidates = (value: ExplorerSpecValue): readonly string[] => typeof value === "string" ? [value] : [...Object.values(value.values), value.otherwise];

function checkInitial(block: Extract<Block, { kind: "decision" }>, blockPath: Path, issue: Issue): void {
  const defaultInitial = typeof block.initial === "string" ? block.initial : block.initial.otherwise;
  for (const initial of candidates(block.initial)) {
    const forcedFailure = initial !== defaultInitial && TaskErrorCodeSchema.safeParse(initial).success;
    if (!block.outcomes.some(outcome => outcome.value === initial && (!outcome.stops || forcedFailure))) issue([...blockPath, "initial"], `decision ${block.id} starts at ${initial}, which is no continuing outcome`);
  }
}

function checkValueReferences(values: [ExplorerSpecValue | undefined, Path][], known: Scope, issue: Issue): void {
  for (const [value, path] of values) {
    if (value === undefined || typeof value === "string") continue;
    const allowed = known.get(value.by);
    if (allowed === undefined) issue(path, `value follows ${value.by}, which is no option or decision`);
    else Object.keys(value.values).forEach(key => {
      if (!allowed.includes(key)) issue(path, `value names ${value.by}=${key}, which it never holds`);
    });
  }
}

const ReviewSpec = z.strictObject({
  unlistedFailure: z.literal("If a run meets anything not listed here, it stops and shows a failure card."),
  options: z.array(z.strictObject({ id: IdSchema, label: TextSchema, ...Gate,
    choices: z.array(z.strictObject({ value: TextSchema, label: TextSchema })).min(2), initial: ReviewValueSchema })),

  launchHold: z.strictObject({ when: ExplorerSpecWhenSchema, reason: TextSchema, stopPoint: TextSchema }).optional(),
  sessions: z.array(z.strictObject({ system: BrowserSystemIdSchema, ...Gate })),
  steps: z.array(z.strictObject({ id: IdSchema, title: TextSchema, system: SystemSchema.optional(), ...Gate,
    description: z.array(TextLineSchema), checks: z.array(TextLineSchema), blocks: z.array(BlockSchema) })).min(1),

  sources: z.record(IdSchema, z.strictObject({ origin: TextSchema, detail: TextSchema,
    reads: z.array(z.strictObject({ system: SystemSchema.optional(), step: IdSchema, page: TextSchema, field: TextSchema })) })),
});

function checkOptions(
  options: z.infer<typeof ReviewSpec>["options"],
  known: Map<string, readonly string[]>,
  values: [ExplorerSpecValue | undefined, Path][],
  issue: Issue,
): void {
  for (const [index, option] of options.entries()) {
    const path = ["options", index];
    if (known.has(option.id)) issue(path, `option ${option.id} repeats`);
    checkGate(option, path, known, issue);
    const choices = option.choices.map(choice => choice.value);
    if (new Set(choices).size !== choices.length) issue(path, `option ${option.id} repeats a choice`);
    values.push([option.initial, [...path, "initial"]]);
    for (const initial of candidates(option.initial)) if (!choices.includes(initial)) issue([...path, "initial"], `option ${option.id} starts at ${initial}, which is no choice`);
    known.set(option.id, choices);
  }
}

export const ExplorerReviewSpecSchema = ReviewSpec.superRefine((spec, context) => {
  const issue = (path: Path, message: string): void => { context.addIssue({ code: "custom", path, message }); };
  const known = new Map<string, readonly string[]>();
  const gate = (item: ExplorerSpecGate, path: Path, scope: Scope = known) => checkGate(item, path, scope, issue);
  const values: [ExplorerSpecValue | undefined, Path][] = [];
  const checkValue = (value: ExplorerSpecValue | undefined, path: Path): void => { values.push([value, path]); };
  const checkBlock = (block: Block, blockPath: Path, own: Scope): void => {
    if (block.kind !== "decision") gate(block, blockPath, own);
    if (block.kind === "pick") for (const [rowIndex, row] of block.rows.entries()) {
      if (row.cells.length !== block.columns.length) issue([...blockPath, "rows", rowIndex], "pick row width differs from its columns");
    }
    if (block.kind === "card") for (const [rowIndex, row] of block.rows.entries()) {
      gate(row, [...blockPath, "rows", rowIndex], own);
      checkValue(row.value, [...blockPath, "rows", rowIndex, "value"]);
      if (spec.sources[row.source] === undefined) issue([...blockPath, "rows", rowIndex, "source"], `row names unknown source ${row.source}`);
    }
    if (block.kind !== "decision") return;
    gate(block, blockPath);
    if (known.has(block.id)) issue(blockPath, `decision ${block.id} repeats an option or decision id`);
    const outcomes = block.outcomes.map(outcome => outcome.value);
    if (new Set(outcomes).size !== outcomes.length) issue(blockPath, `decision ${block.id} repeats an outcome`);
    block.outcomes.forEach((outcome, index) => { gate(outcome, [...blockPath, "outcomes", index]); });
    checkValue(block.initial, [...blockPath, "initial"]);
    checkInitial(block, blockPath, issue);
    known.set(block.id, outcomes);
  };
  checkOptions(spec.options, known, values, issue);
  if (spec.launchHold !== undefined) gate(spec.launchHold, ["launchHold"]);
  spec.sessions.forEach((session, index) => { gate(session, ["sessions", index]); });
  for (const [stepIndex, step] of spec.steps.entries()) {
    const path = ["steps", stepIndex];
    gate(step, path);
    const own = new Map(known);
    for (const block of step.blocks) if (block.kind === "decision") own.set(block.id, block.outcomes.map(outcome => outcome.value));
    [...step.description.map((line, index) => [line, "description", index] as const), ...step.checks.map((line, index) => [line, "checks", index] as const)]
      .forEach(([line, list, index]) => { gate(line, [...path, list, index], own); });
    for (const [blockIndex, block] of step.blocks.entries()) {
      checkBlock(block, [...path, "blocks", blockIndex], own);
    }
  }
  checkValueReferences(values, known, issue);
});
export type ExplorerReviewSpec = z.infer<typeof ExplorerReviewSpecSchema>;
