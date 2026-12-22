import { storedRunFailure } from "./authority-errors.js";
import { CatalogedError } from "../../../models/failures/cataloged-error.js";
import { channel } from "node:diagnostics_channel";
import { z } from "zod";
import type { AuthorityTableName } from "../../../models/config/authority.js";
import { ErrorCatalogCodeSchema } from "../../../models/failures/error-catalog.js";
import { serializeErrorCauses } from "../../../models/failures/error-origins.js";
import { ModelFrameSchema } from "./read-model/model-protocol.js";
import { ModelRefusalError, refusalDetailOf } from "./read-model/refusal-cause.js";
import type { AuthorityDatabase } from "./authority-database.js";
import { ReadLaneNameSchema, type ReadLaneName, type ReadLaneStart, type readLaneLogSources } from "./read-lane-admission.js";

export const readLaneSlices = channel("relay.dashboard.read-lane-slice");
export const ReadLaneSliceSchema = z.strictObject({
  read: z.string(), lane: ReadLaneNameSchema, elapsedMs: z.number().nonnegative(),
  outcome: z.enum(["yielded", "completed", "failed"]),
});

const ReadPositionSchema = z.strictObject({
  source: z.string().min(1),
  schemaVersion: z.number().int().positive(),
  schemaCookie: z.number().int(),
  authorityGeneration: z.number().int().nonnegative(),
  changeLogSeq: z.number().int().nonnegative(),
  timelineThrough: z.number().int().nonnegative().nullable(),
  processRevision: z.number().int().nonnegative().nullable(),
  validUntil: z.number().int().nullable(),
});
export type ReadPosition = z.infer<typeof ReadPositionSchema>;

export interface LaneReadContext {
  readonly start: ReadLaneStart;
  readonly native: AuthorityDatabase;
  readonly history: AuthorityDatabase;
  readonly logs: ReturnType<typeof readLaneLogSources>;
  readonly nowMs: number;
  readonly processFacts: unknown;
  snapshotAt(position: Readonly<Pick<ReadPosition, "schemaVersion" | "schemaCookie" | "authorityGeneration" | "changeLogSeq">>): void;
  retain(resource: Readonly<{ close(): void; inTransaction(): boolean }>): void;
}

export type LaneWarmContext = Pick<LaneReadContext, "start" | "native" | "history" | "logs" | "nowMs" | "retain">;

type AtomicLaneRead<Args, Result> = {
  readonly priority: "interactive" | "background";
  readonly source?: never;
  run(this: void, context: LaneReadContext, args: Args): Result;
  readonly chunks?: never;
};
type ChunkedLaneRead<Args, Result> = {
  readonly priority: "background";
  readonly source?: "native";
  readonly jsonBody?: true;
  readonly run?: never;
  chunks(this: void, context: LaneReadContext, args: Args): Generator<void, Result, void>;
};
type LaneReadExecution<Args, Result> = AtomicLaneRead<Args, Result> | ChunkedLaneRead<Args, Result>;

export type LaneReadDefinition<Args, Result> = LaneReadExecution<Args, Result> & {
  readonly id: string;
  readonly module: string;
  readonly name: string;
  readonly lane: ReadLaneName;
  readonly tables: readonly AuthorityTableName[];
  readonly cache: boolean;
  readonly ignoreSettingsCommands: boolean;
  readonly timeline: boolean;
  readonly processFacts: boolean;
  readonly cacheMs: number | undefined;
  readonly args: z.ZodType<Args>;
  readonly warm: ((context: LaneWarmContext) => void) | undefined;
  readonly prebuild: ((context: LaneWarmContext) => void) | undefined;
  readonly sourceProof: "per-statement" | "per-read";
  readonly nameRunFailures: boolean;
};

export const definitions = new Map<string, LaneReadDefinition<unknown, unknown>>();
export const laneReadId = (module: string, name: string) => `${module}#${name}`;

type LaneReadOptions<Args> = Readonly<{
  lane: ReadLaneName; args: z.ZodType<Args>; tables?: readonly AuthorityTableName[]; cache?: boolean; ignoreSettingsCommands?: boolean;
  timeline?: boolean; processFacts?: boolean; cacheMs?: number;
  warm?(context: LaneWarmContext): void; prebuild?(context: LaneWarmContext): void; sourceProof?: "per-statement" | "per-read";
  nameRunFailures?: boolean;
}>;

export function defineLaneRead<Args, Result>(module: string, name: string, spec: LaneReadOptions<Args> & AtomicLaneRead<Args, Result>): LaneReadDefinition<Args, Result> & AtomicLaneRead<Args, Result>;
export function defineLaneRead<Args, Result>(module: string, name: string, spec: LaneReadOptions<Args> & ChunkedLaneRead<Args, Result>): LaneReadDefinition<Args, Result> & ChunkedLaneRead<Args, Result>;
export function defineLaneRead<Args, Result>(module: string, name: string, spec: LaneReadOptions<Args> & LaneReadExecution<Args, Result>): LaneReadDefinition<Args, Result> {
  const id = laneReadId(module, name);
  if (definitions.has(id)) throw new Error(`read-lane-read-duplicate: ${name}`);
  const execution = spec.chunks === undefined ? { priority: spec.priority, run: spec.run }
    : { priority: spec.priority, chunks: spec.chunks, ...(spec.source === undefined ? {} : { source: spec.source }),
      ...(spec.jsonBody === undefined ? {} : { jsonBody: spec.jsonBody }) };
  const definition: LaneReadDefinition<Args, Result> = Object.freeze({ id, module, name, lane: spec.lane, ...execution,
    tables: Object.freeze([...spec.tables ?? []]), cache: spec.cache !== false && (spec.tables?.length ?? 0) > 0,
    ignoreSettingsCommands: spec.ignoreSettingsCommands ?? false, timeline: spec.timeline ?? false, processFacts: spec.processFacts ?? false,
    cacheMs: spec.cacheMs, args: spec.args, warm: spec.warm, prebuild: spec.prebuild,
    sourceProof: spec.sourceProof ?? "per-statement", nameRunFailures: spec.nameRunFailures === true });
  definitions.set(id, definition);
  return definition;
}

const LANE_COUNT = ReadLaneNameSchema.options.length;
export const laneGate = Object.freeze({
  LANE_COUNT,
  GATE_FLAG: 0,
  GATE_LENGTH: 1 + LANE_COUNT,
  laneIndex: (name: ReadLaneName) => ReadLaneNameSchema.options.indexOf(name),
  readingAt: (lane: number) => 1 + lane,
});

export const RequestSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("read"), id: z.number().int().positive(), beginSeq: z.number().int().nonnegative(), module: z.string().min(1), name: z.string().min(1), key: z.string().min(1), args: z.unknown(),
    priority: z.enum(["initial-snapshot", "interactive", "background"]), nowMs: z.number().int(), processRevision: z.number().int().nonnegative().nullable(), processFacts: z.unknown() }),
  z.strictObject({ kind: z.literal("cancel"), id: z.number().int().positive() }),
  z.strictObject({ kind: z.literal("checkpoint"), id: z.number().int().positive() }),
  z.strictObject({ kind: z.literal("close") }),
]);
export type LaneRequest = z.infer<typeof RequestSchema>;
export type LaneReadMessage = Extract<LaneRequest, { kind: "read" }>;
export const LaneDataSchema = z.strictObject({ start: z.unknown(), gate: z.instanceof(Int32Array), activity: z.instanceof(Uint8Array), clock: z.enum(["system", "host"]) });
export const CheckpointRowSchema = z.strictObject({ busy: z.number().int(), log: z.number().int(), checkpointed: z.number().int() });
const CheckpointSpanSchema = z.strictObject({ startedAtMs: z.number(), finishedAtMs: z.number() });
export type LaneReadCheckpoint = z.infer<typeof CheckpointRowSchema> & z.infer<typeof CheckpointSpanSchema>;
const ReadIdsSchema = z.array(z.number().int().positive()).min(1);
const ReadCauseCodeSchema = z.union([ErrorCatalogCodeSchema, z.enum(["SCHEMA_INVALID", "ROW_READ_DEADLINE_EXCEEDED", "ROW_REFUSAL_UNDESCRIBED"])]);
type ReadCauseCode = z.infer<typeof ReadCauseCodeSchema>;

export const ReplySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("ready") }),
  z.strictObject({ kind: z.literal("model"), frame: ModelFrameSchema }),
  z.strictObject({ kind: z.literal("read"), ids: ReadIdsSchema, body: z.string(), position: ReadPositionSchema, cached: z.boolean(),
    beginSeq: z.number().int().nonnegative() }),
  z.strictObject({ kind: z.literal("read-failed"), ids: ReadIdsSchema, message: z.string().min(1),
    code: z.literal("STORAGE_SNAPSHOT_CHANGED").optional(), causeCode: ReadCauseCodeSchema.optional() }),
  z.strictObject({ kind: z.literal("cancelled"), id: z.number().int().positive() }),
  z.strictObject({ kind: z.literal("checkpoint"), id: z.number().int().positive(), ...CheckpointRowSchema.shape, ...CheckpointSpanSchema.shape }),
  z.strictObject({ kind: z.literal("checkpoint-failed"), id: z.number().int().positive(), message: z.string().min(1) }),
]);
export type LaneReply = z.infer<typeof ReplySchema>;

export class ReadSupersededError extends CatalogedError<"READ_SUPERSEDED"> {
  constructor() {
    super("READ_SUPERSEDED", { disposition: "refused", retryable: false, wireText: "catalog" }, "read-superseded");
    this.name = "ReadSupersededError";
  }
}
export class ReadLaneStartError extends Error {
  constructor(cause: unknown, readonly exited: Promise<void>) {
    super(cause instanceof Error ? cause.message : "read-lane-start-failed", { cause });
    this.name = "ReadLaneStartError";
  }
}

export class ReadLaneRestartedError extends CatalogedError<"READ_LANE_RESTARTED"> {
  constructor(cause?: unknown) {
    super("READ_LANE_RESTARTED", { disposition: "refused", retryable: true, wireText: "catalog" }, "read-lane-restarted", { cause });
    this.name = "ReadLaneRestartedError";
  }
}
export class ReadLaneClosedError extends Error {
  readonly code = "read-lane-closed";
  constructor() { super("read-lane-closed"); this.name = "ReadLaneClosedError"; }
}

function approvedReadCause(code: unknown): ReadCauseCode | undefined {
  if (code === "SCHEMA_INVALID") return code;
  if (code === "DASHBOARD_READ_FAILED" || code === "INTERNAL_FAILURE") return undefined;
  return ErrorCatalogCodeSchema.safeParse(code).data;
}

function cataloguedReadCause(error: Error): ReadCauseCode | undefined {
  if (error instanceof ModelRefusalError) return error.refusal.code;
  const own = approvedReadCause("code" in error ? error.code : undefined);
  return own ?? approvedReadCause(serializeErrorCauses(error)[0]?.code);
}

export class ReadLaneReadError extends Error {
  constructor(message: string, readonly code?: ReadCauseCode) { super(message); this.name = "ReadLaneReadError"; }

  static failure(error: unknown, nameRunFailures: boolean, workflowOf?: (runId: string) => string | undefined): { causeCode: ReadCauseCode; message: string } {
    const detail = nameRunFailures ? storedRunFailure(error, workflowOf) : undefined;
    if (detail !== undefined) {
      const { workflow } = detail;
      return { causeCode: "DAILY_RECORDS_RUN_UNREADABLE",
        message: `Daily records could not read run ${detail.runId}${workflow === undefined ? "" : ` (${workflow})`}. Open that run's Logs.` };
    }
    return { causeCode: ReadLaneReadError.causeCode(error), message: error instanceof Error && error.message !== "" ? error.message : "read-lane-read-failed" };
  }

  static causeDetail(error: unknown): string | undefined { return refusalDetailOf(error); }

  static causeCode(error: unknown, fallback: ReadCauseCode = "ROW_REFUSAL_UNDESCRIBED"): ReadCauseCode {
    if (fallback === "SCHEMA_INVALID") return fallback;
    const pending = [error], seen = new Set<Error>();
    let first: ReadCauseCode | undefined;
    while (pending.length > 0 && seen.size < 16) {
      const cause = pending.shift();
      if (cause instanceof z.ZodError) return "SCHEMA_INVALID";
      if (!(cause instanceof Error) || seen.has(cause)) continue;
      seen.add(cause);
      const code = cataloguedReadCause(cause);
      if (code === "SCHEMA_INVALID" || code === "DAILY_RECORDS_RUN_UNREADABLE") return code;
      first ??= code;
      pending.push(cause.cause);
      if (cause instanceof AggregateError) pending.push(...(cause.errors as readonly unknown[]));
    }
    return first ?? fallback;
  }
}
