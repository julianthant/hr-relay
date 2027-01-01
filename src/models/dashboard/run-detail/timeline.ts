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

import { RunStepStateSchema } from "../primitives.js";
import { TerminalNotRunReasonSchema } from "../../run/lifecycle-vocabulary.js";

export const TimelineNotRunReasonSchema = TerminalNotRunReasonSchema;

const TimelineDurationSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("present"), ms: z.number().int().nonnegative() }),
  z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
]);
export type TimelineDuration = z.infer<typeof TimelineDurationSchema>;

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
  state: RunStepStateSchema,
  notRun: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
    z.strictObject({ state: z.literal("present"), reason: TimelineNotRunReasonSchema }),
  ]),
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
const TimelineStepStateSchema = z.enum([...RunStepStateSchema.options, "replayed"]);

const TimelineReplaySourceSchema = z.strictObject({
  attempt: z.number().int().positive(),
  claimGeneration: z.number().int().positive().optional(),
});

const TimelineStepMemberWireSchema = z.strictObject({
  nodeId: NodeIdSchema.optional(),
  additionalNodeIds: z.array(NodeIdSchema).min(1).optional(),
  categoryKey: TimelineCategoryKeySchema.optional(),
  label: z.string().min(1),
  state: TimelineStepStateSchema,
  durationSec: z.number().int().nonnegative().optional(),
  replayedFrom: TimelineReplaySourceSchema.optional(),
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
    context.addIssue({
      code: "custom",
      path: ["durationSec"],
      message: "a replayed member has no measurement; a replay emits no span to measure",
    });
  }
});

export const TypedValueMarkSchema = z.enum(["Typed by hand", "From the earlier run"]);
export type TypedValueMark = z.infer<typeof TypedValueMarkSchema>;

const TimelineTypedValuesWireSchema = z.strictObject({
  title: z.literal("Operator-entered values"),
  reading: z.literal("Not run, typed by hand"),
  fields: z.array(z.union([
    z.strictObject({ key: z.string().min(1), label: z.string().min(1), value: z.string().min(1), mark: TypedValueMarkSchema }),
    z.strictObject({ key: z.string().min(1), label: z.string().min(1), withheld: z.literal(true), mark: TypedValueMarkSchema }),
  ])),
  doneByHand: z.array(NodeIdSchema).min(1).optional(),
});
export type TimelineTypedValuesWire = z.infer<typeof TimelineTypedValuesWireSchema>;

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

export const TimelineStepWireSchema = z.strictObject({
  system: z.union([BrowserSystemIdSchema, z.literal("local")]).optional(),
  key: TimelineCategoryKeySchema.optional(),
  label: z.string().min(1),
  state: TimelineStepStateSchema,
  childWait: z.literal(true).optional(),
  durationSec: z.number().int().nonnegative().optional(),
  executions: z.number().int().min(2).optional(),
  members: z.array(TimelineStepMemberWireSchema).min(1),
  typedValues: TimelineTypedValuesWireSchema.optional(),
  usesTyped: TimelineUsesTypedWireSchema.optional(),
}).refine(step => !step.childWait || step.state === "active" || step.state === "blocked", {
  path: ["childWait"], message: "only an active or blocked step can wait for children",
});
export type TimelineStepWire = z.infer<typeof TimelineStepWireSchema>;

export const TimelineWireSchema = z.strictObject({
  events: z.array(TimelineEventWireSchema),
  steps: z.array(TimelineStepWireSchema).optional(),
})
  .superRefine((timeline, context) => {
    if (timeline.steps !== undefined && timeline.steps.filter(step => step.childWait).length > 1) {
      context.addIssue({ code: "custom", path: ["steps"], message: "only one step can wait for children" });
    }
    const ids = timeline.events.map(({ noteId }) => noteId);
    const sequences = timeline.events.map(({ sequence }) => sequence);
    if (new Set(ids).size !== ids.length) context.addIssue({ code: "custom", path: ["events"], message: "timeline note ids must be unique" });
    if (new Set(sequences).size !== sequences.length) context.addIssue({ code: "custom", path: ["events"], message: "timeline sequences must be unique" });
  });
