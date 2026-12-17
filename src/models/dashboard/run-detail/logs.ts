import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { z } from "zod";
import { DataObservationOriginSchema } from "../../events/data-observation-origin.js";
import {
  ArtifactIdSchema,
  BrowserSessionIdSchema,
  BrowserSystemIdSchema,
  DiagnosticBundleIdSchema,
  IsoInstantSchema,
  NodeIdSchema,
  NoteIdSchema,
  ProjectionCursorSchema,
  RunIdSchema,
  TaskIdSchema,
  TraceIdSchema,
} from "../../../rules/identity/ids.js";
import { NoteFieldWireSchema, ObservedDataPointWireSchema } from "../../events/span-wire.js";
import { NativeRunEventWireSchema } from "./timeline.js";
import { DeclaredActionReasonSchema, DeclaredActionStateSchema, ObservedDataDirectionSchema } from "../../workflow/operation-action-identity.js";

export const NoteWireSchema = z.strictObject({
  native: NativeRunEventWireSchema.optional(),
  noteId: NoteIdSchema,
  runId: RunIdSchema,
  sequence: z.number().int().nonnegative(),
  at: IsoInstantSchema,
  level: z.enum(["info", "warning", "error"]),
  message: z.string().min(1),
  fields: z.array(NoteFieldWireSchema).optional(),
  operatorAction: z.strictObject({
    kind: z.enum(["click", "fill", "read", "action", "screenshot"]),
    value: z.string().optional(),
    label: z.string().min(1),
    registryLabel: z.literal(true).optional(),
    sessionId: BrowserSessionIdSchema.optional(),
    system: BrowserSystemIdSchema.optional(),
    state: DeclaredActionStateSchema.optional(),
    reason: DeclaredActionReasonSchema.optional(),
  }).optional(),
  screenshot: z.strictObject({ bundleId: DiagnosticBundleIdSchema, artifactId: ArtifactIdSchema, sessionId: BrowserSessionIdSchema }).optional(),
});

/** Notes and spans share one sequenced log; notes retain their own wire arm. */
const LogRowBase = {
  native: NativeRunEventWireSchema.optional(),
  logId: NoteIdSchema,
  sequence: z.number().int().nonnegative(),
} as const;

const LogProducerWireSchema = z.strictObject({
  nodeId: NodeIdSchema,
  step: z.string().min(1),
  taskId: TaskIdSchema,
  system: BrowserSystemIdSchema.optional(),
});

const LogSpanIdentityWireSchema = z.strictObject({
  attempt: z.number().int().positive(),
  traceId: TraceIdSchema,
  spanPath: z.string().min(1),
});

export const ObservedLogRowWireSchema = z.strictObject({
  kind: z.literal("observed"),
  ...LogRowBase,
  at: IsoInstantSchema,
  ...LogSpanIdentityWireSchema.shape,
  producer: LogProducerWireSchema,
  points: z.array(ObservedDataPointWireSchema).min(1),
  /* A field carries its observed value, or `unread` when the node's read failed before observing it. */
  displayFields: z.array(z.union([
    z.strictObject({ direction: ObservedDataDirectionSchema, label: z.string().min(1), value: z.string().min(1),
      causal: z.strictObject({ declaration: z.string().min(1), origin: DataObservationOriginSchema }).optional() }),
    z.strictObject({ direction: z.literal("read"), label: z.string().min(1), unread: z.literal(true) }),
  ])).optional(),
});

export const LogRowWireSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("note"),
    ...LogRowBase,
    note: NoteWireSchema,
  }).superRefine((row, context) => {
    if (row.logId !== row.note.noteId) {
      context.addIssue({ code: "custom", path: ["logId"], message: "a note row's log id must be its existing note id" });
    }
    if (row.sequence !== row.note.sequence) {
      context.addIssue({ code: "custom", path: ["sequence"], message: "a note row and its existing note must carry one sequence" });
    }
  }),
  ObservedLogRowWireSchema,
  z.strictObject({
    kind: z.literal("transaction-fenced"),
    ...LogRowBase,
    at: IsoInstantSchema,
    ...LogSpanIdentityWireSchema.shape,
    producer: LogProducerWireSchema,
  }),
]);
export type LogRowWire = z.infer<typeof LogRowWireSchema>;

/** Immutable combined-log snapshot plus the next zero-based row offset. */
export const LogPageCursorSchema = z.string()
  .regex(/^lc:[0-9a-f]{64}:[1-9]\d*$/, "log cursor must be lc:<snapshot digest>:<positive offset>")
  .brand<"LogPageCursor">();

export const DryRunPreviewWireSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("pending") }),
  z.strictObject({ state: z.literal("unavailable"), reason: z.enum(["preview-authority-unavailable", "preview-not-completed", "preview-result-unreadable"]) }),
  z.strictObject({ state: z.literal("available"), coverage: z.enum(["full", "partial"]), stages: z.array(z.strictObject({
    id: NodeIdSchema, label: z.string().min(1), state: z.enum(["exercised", "unavailable", "skipped"]), detail: z.string().min(1),
    submitNotClicked: z.literal(true).optional(),
    sample: z.strictObject({ label: z.literal("dry-run sample"), value: z.string().min(1) }).optional(),
  })) }),
]);

export const RunLogSearchQuerySchema = z.string().trim().min(1).max(256);
export const RunLogSearchResponseSchema = z.strictObject({
  runId: RunIdSchema,
  indexedNoteIds: z.array(z.uuid()),
  matchedNoteIds: z.array(z.uuid()),
});
export type RunLogSearchResponse = z.output<typeof RunLogSearchResponseSchema>;

export const NotePageSchema = z.strictObject({
  runId: RunIdSchema,
  dryRunPreview: DryRunPreviewWireSchema.optional(),
    /* The one combined page; optional only so a frozen archive written before observed-log rows existed remains readable, and `notes` stays as an exact compatibility mirror. */
  rows: z.array(LogRowWireSchema).optional(),
  notes: z.array(NoteWireSchema),
  nextCursor: z.discriminatedUnion("state", [
    // `ProjectionCursorSchema` is retained only for archived note pages written
    // before immutable combined-log snapshots. Live queries emit `lc:`.
    z.strictObject({ state: z.literal("present"), value: z.union([LogPageCursorSchema, ProjectionCursorSchema]) }),
    z.strictObject({ state: z.literal("absent"), reason: z.literal("end-of-page") }),
  ]),
}).superRefine((page, context) => {
  if (page.notes.some(({ runId }) => runId !== page.runId)) context.addIssue({ code: "custom", path: ["notes"], message: "note run identities must match page" });
  const ids = page.notes.map(({ noteId }) => noteId);
  if (new Set(ids).size !== ids.length) context.addIssue({ code: "custom", path: ["notes"], message: "note ids must be unique" });
  if (page.rows !== undefined) {
    const sequences = page.rows.map(({ sequence }) => sequence);
    if (new Set(sequences).size !== sequences.length) context.addIssue({ code: "custom", path: ["rows"], message: "log row sequences must be unique" });
    const rowNotes = page.rows.flatMap((row) => row.kind === "note" ? [row.note] : []);
    const sameNotes = rowNotes.length === page.notes.length && rowNotes.every((note, index) => {
      const mirrored = page.notes[index];
      return mirrored !== undefined
        && note.noteId === mirrored.noteId
        && note.runId === mirrored.runId
        && note.sequence === mirrored.sequence
        && note.at === mirrored.at
        && note.level === mirrored.level
        && (note.native === undefined ? mirrored.native === undefined : mirrored.native !== undefined
          && canonicalJsonStringify(note.native) === canonicalJsonStringify(mirrored.native))
        && note.message === mirrored.message
        && canonicalJsonStringify(note.operatorAction ?? null) === canonicalJsonStringify(mirrored.operatorAction ?? null);
    });
    if (!sameNotes) {
      context.addIssue({ code: "custom", path: ["notes"], message: "notes must exactly mirror the note rows of this combined log page" });
    }
  }
});
