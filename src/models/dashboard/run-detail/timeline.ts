import { z } from "zod";
import {
  BrowserSystemIdSchema,
  IsoInstantSchema,
  NodeIdSchema,
  PositiveIntSchema,
  NoteIdSchema,
  RunIdSchema,
  TraceIdSchema,
} from "../../../rules/identity/ids.js";
import { TimelineCategoryKeySchema } from "../../workflow/presentation.js";
import { TerminalNotRunReasonSchema as SpanNotRunReasonSchema } from "../../run/result.js";

export const RunStepStateSchema = z.enum(["pending", "active", "done", "failed", "blocked", "cancelled", "skipped"]);

/** The closed `not-run` reasons a conditional node can record — the SAME vocabulary the durable result uses; the timeline never invents a third value. */
export const TimelineNotRunReasonSchema = SpanNotRunReasonSchema;

/** How long ONE step took, or why that is not a number: the executor's own span measurement for the SAME `(attempt, spanPath)` identity, never a wall-clock reconstruction. */
const TimelineDurationSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("present"), ms: z.number().int().nonnegative() }),
  z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
]);
export type TimelineDuration = z.infer<typeof TimelineDurationSchema>;

/** Read a timeline event's duration FORWARD: `durationMs` is optional on the wire only so a record frozen into an archived run before the leaf existed still parses. */
export function timelineEventDuration(
  event: Readonly<{ durationMs?: TimelineDuration }>,
): TimelineDuration {
  return event.durationMs ?? {
    state: "absent",
    reason: "this record was frozen before per-step durations were served; no measurement was stored",
  };
}

export const NativeRunEventWireSchema = z.strictObject({
  eventId: z.uuid(),
  order: PositiveIntSchema,
  runId: RunIdSchema,
  attempt: PositiveIntSchema,
  traceId: TraceIdSchema,
  spanPath: z.string().min(1).optional(),
  nodeId: NodeIdSchema.optional(),
}).refine(identity => identity.spanPath !== undefined || identity.nodeId !== undefined, {
  message: "a native event must name its node or span",
});
export type NativeRunEventWire = z.infer<typeof NativeRunEventWireSchema>;

export const TimelineEventWireSchema = z.strictObject({
  native: NativeRunEventWireSchema.optional(),
  categoryKey: TimelineCategoryKeySchema.optional(),
  noteId: NoteIdSchema,
  sequence: z.number().int().nonnegative(),
  at: IsoInstantSchema,
  label: z.string().min(1),
    /* `skipped` is its own arm and is NOT a flavour of `cancelled`: a node whose `when` was false was never started by anyone. */
  state: RunStepStateSchema,
    /* WHY a `skipped` step did not run, carried through from the executor's span rather than re-derived; absence stays explicit, never borrowing a plausible reason. */
  notRun: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
    z.strictObject({ state: z.literal("present"), reason: TimelineNotRunReasonSchema }),
  ]),
    /* This step's OWN measured duration; optional on the wire only for read-forward, and read through the helper so a reasoned absence stays reasoned. */
  durationMs: TimelineDurationSchema.optional(),
}).superRefine((event, context) => {
  if (event.state !== "skipped" && event.notRun.state === "present") {
    context.addIssue({
      code: "custom",
      path: ["notRun"],
      message: `a ${event.state} timeline event cannot carry a not-run reason`,
    });
  }
});
/** `replayed` is its own arm, and it is NOT a flavour of `pending`: a replayed node emits NO spans by design, so the fold had nothing to measure. */
const TimelineStepStateSchema = z.enum([...RunStepStateSchema.options, "replayed"]);

/** WHERE a replayed step's stored fact came from — the checkpoint row's own identity, never a derived one, with the claim generation absent for a row that names none. */
const TimelineReplaySourceSchema = z.strictObject({
  attempt: z.number().int().positive(),
  claimGeneration: z.number().int().positive().optional(),
});

/** One displayed substep, with the exact node IDs whose events belong to it. */
const TimelineStepMemberWireSchema = z.strictObject({
  nodeId: NodeIdSchema.optional(),
  additionalNodeIds: z.array(NodeIdSchema).min(1).optional(),
  categoryKey: TimelineCategoryKeySchema.optional(),
  label: z.string().min(1),
  state: TimelineStepStateSchema,
  /** Sum of this node's measured execution durations; absent when none measured. */
  durationSec: z.number().int().nonnegative().optional(),
  /** Present exactly when this member replayed; see the refinement. */
  replayedFrom: TimelineReplaySourceSchema.optional(),
    /* WHY a `skipped` member did not run, read off its span's own closed reason and never re-derived; it is what lets the strip draw an operator-asserted member distinctly. */
  notRunReason: TimelineNotRunReasonSchema.optional(),
}).superRefine((member, context) => {
  if (member.state !== "skipped" && member.notRunReason !== undefined) {
    context.addIssue({
      code: "custom",
      path: ["notRunReason"],
      message: `a ${member.state} member cannot carry a not-run reason`,
    });
  }
  if ((member.state === "replayed") !== (member.replayedFrom !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["replayedFrom"],
      message: `a replayed member names the checkpoint it replayed and nothing else may: state ${member.state}`,
    });
  }
  if (member.state === "replayed" && member.durationSec !== undefined) {
    // Replay has no measured duration; zero would claim instantaneous execution.
    context.addIssue({
      code: "custom",
      path: ["durationSec"],
      message: "a replayed member has no measurement; a replay emits no span to measure",
    });
  }
});

/** Where a value the run used instead of a reading came from: typed at start, or copied unedited from the Rerun's source run. */
export const TypedValueMarkSchema = z.enum(["Typed by hand", "From the earlier run"]);
export type TypedValueMark = z.infer<typeof TypedValueMarkSchema>;

/** The values typed in place of a step's reading, each under the label it was typed with. */
const TimelineTypedValuesWireSchema = z.strictObject({
  title: z.literal("Operator-entered values"),
  reading: z.literal("Not run, typed by hand"),
  fields: z.array(z.union([
    z.strictObject({ key: z.string().min(1), label: z.string().min(1), value: z.string().min(1), mark: TypedValueMarkSchema }),
    /** A value holding one of the run's protected inputs is named, never shown. */
    z.strictObject({ key: z.string().min(1), label: z.string().min(1), withheld: z.literal(true), mark: TypedValueMarkSchema }),
  ])),
  /** The step's form actions the typed values stand for: done outside Relay, not read by hand. */
  doneByHand: z.array(NodeIdSchema).min(1).optional(),
});
export type TimelineTypedValuesWire = z.infer<typeof TimelineTypedValuesWireSchema>;

/** A step whose nodes read values typed for another step names them. */
const TimelineUsesTypedWireSchema = z.strictObject({
  line: z.string().min(1),
  labels: z.array(z.string().min(1)).min(1),
}).superRefine((uses, context) => {
  if (uses.line !== usesTypedLine(uses.labels)) {
    context.addIssue({ code: "custom", path: ["line"], message: "the uses line names exactly its labels" });
  }
});
export type TimelineUsesTypedWire = z.infer<typeof TimelineUsesTypedWireSchema>;

export function usesTypedLine(labels: readonly string[]): string {
  return `Uses values typed by hand: ${labels.join(", ")}`;
}

/** The CATEGORICAL timeline step: one segment per descriptor-declared category (or per node for a workflow that declares nothing), never one per raw execution. */
export const TimelineStepWireSchema = z.strictObject({
  system: z.union([BrowserSystemIdSchema, z.literal("local")]).optional(),
  key: TimelineCategoryKeySchema.optional(),
  label: z.string().min(1),
  state: TimelineStepStateSchema,
  /** Sum of measured member durations; absent when nothing was measured. */
  durationSec: z.number().int().nonnegative().optional(),
  /** Max executions of any one member node; present only when ≥ 2. */
  executions: z.number().int().min(2).optional(),
  members: z.array(TimelineStepMemberWireSchema).min(1),
  /** Present when the run was started with this step's values typed. */
  typedValues: TimelineTypedValuesWireSchema.optional(),
  usesTyped: TimelineUsesTypedWireSchema.optional(),
});
export type TimelineStepWire = z.infer<typeof TimelineStepWireSchema>;

export const TimelineWireSchema = z.strictObject({
  events: z.array(TimelineEventWireSchema),
    /* Categorical steps, optional on the wire ONLY so a record frozen before the field existed still parses; a live serve always carries it. */
  steps: z.array(TimelineStepWireSchema).optional(),
})
  .superRefine((timeline, context) => {
    const ids = timeline.events.map(({ noteId }) => noteId);
    const sequences = timeline.events.map(({ sequence }) => sequence);
    if (new Set(ids).size !== ids.length) context.addIssue({ code: "custom", path: ["events"], message: "timeline note ids must be unique" });
    if (new Set(sequences).size !== sequences.length) context.addIssue({ code: "custom", path: ["events"], message: "timeline sequences must be unique" });
    // Derived display labels may repeat; declared category uniqueness is factory-owned.
  });
