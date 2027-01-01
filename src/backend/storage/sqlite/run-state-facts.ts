import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { PredecessorRunRecord } from "../../../models/run/record.js";
import { ActorIdSchema, IsoInstantSchema, PositiveIntSchema, RunIdSchema, WorkerIdSchema } from "../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import {
  SpanOutcomeWireSchema,
  TerminalNotRunReasonSchema,
} from "../../../models/run/lifecycle-vocabulary.js";

export const RUN_STATE_FACTS_SCHEMA_VERSION = 54;

const StepIdentity = {
  attempt: PositiveIntSchema,
  execution: z.string().min(1),
  at: IsoInstantSchema,
};
const AdmittedRunSchema = z.strictObject({
  kind: z.literal("admitted"), actorId: ActorIdSchema, title: z.string().nullable(), subtitle: z.string().nullable(),
});
const ClaimedRunSchema = z.strictObject({
  kind: z.literal("claimed"), workerId: WorkerIdSchema, attempt: PositiveIntSchema, at: IsoInstantSchema,
});
export const StoredQueueFactSchema = z.strictObject({ key: z.string().min(1), value: z.string().trim().min(1).max(200) });
export type StoredQueueFact = z.infer<typeof StoredQueueFactSchema>;
export const RunStateFactSchema = z.discriminatedUnion("kind", [
  AdmittedRunSchema,
  ClaimedRunSchema,
  z.strictObject({ kind: z.literal("step-started"), ...StepIdentity, name: z.string().min(1) }),
  z.strictObject({ kind: z.literal("step-finished"), ...StepIdentity, outcome: SpanOutcomeWireSchema,
    notRunReason: TerminalNotRunReasonSchema.nullable(), queueFacts: z.array(StoredQueueFactSchema).max(3).optional() }),
]);
export type RunStateFact = z.infer<typeof RunStateFactSchema>;
export type RunAdmissionFact = z.infer<typeof AdmittedRunSchema>;
export type RunStepFact = Extract<RunStateFact, { kind: "step-started" | "step-finished" }>;

const RowSchema = z.strictObject({
  cursor: PositiveIntSchema, run_id: RunIdSchema, payload_json: z.string(),
  kind: z.enum(["admitted", "claimed", "step-started", "step-finished"]),
  worker_id: WorkerIdSchema.nullable(),
});

export function runStateFactFromRow(raw: unknown) {
  const row = RowSchema.parse(raw);
  const fact = RunStateFactSchema.parse(JSON.parse(row.payload_json));
  if (row.kind !== fact.kind || row.worker_id !== (fact.kind === "claimed" ? fact.workerId : null)) {
    throw new Error("run-state-fact-columns-mismatch");
  }
  return { runId: row.run_id, cursor: row.cursor, fact };
}

export function assertRunStateFactOwner(run: PredecessorRunRecord, row: ReturnType<typeof runStateFactFromRow>): void {
  if (row.runId !== run.envelope.runId || ("attempt" in row.fact && row.fact.attempt > run.envelope.attempt)) {
    throw new Error("run-state-fact-owner-mismatch");
  }
}

export function appendRunStateFact(database: DatabaseSync, runId: string, input: RunStateFact): number {
  const fact = RunStateFactSchema.parse(input);
  return Number(database.prepare("INSERT INTO run_state_facts(run_id,payload_json) VALUES(?,?)")
    .run(RunIdSchema.parse(runId), canonicalJsonStringify(fact)).changes);
}

export function createRunStateFacts(database: DatabaseSync) {
  let list: ReturnType<DatabaseSync["prepare"]> | undefined;
  let lastClaim: ReturnType<DatabaseSync["prepare"]> | undefined;
  let admission: ReturnType<DatabaseSync["prepare"]> | undefined;
  return {
    list: (runId: string) => (list ??= database.prepare("SELECT * FROM run_state_facts WHERE run_id=? ORDER BY cursor"))
      .all(RunIdSchema.parse(runId)).map(runStateFactFromRow),
    admission(runId: string) {
      const raw = (admission ??= database.prepare("SELECT * FROM run_state_facts WHERE run_id=? AND kind='admitted'"))
        .get(RunIdSchema.parse(runId));
      return raw === undefined ? undefined : AdmittedRunSchema.parse(runStateFactFromRow(raw).fact);
    },
    lastClaim(workerId: string) {
      const raw = (lastClaim ??= database.prepare("SELECT * FROM run_state_facts WHERE kind='claimed' AND worker_id=? ORDER BY cursor DESC LIMIT 1"))
        .get(WorkerIdSchema.parse(workerId));
      if (raw === undefined) return undefined;
      const row = runStateFactFromRow(raw);
      return { runId: row.runId, attempt: ClaimedRunSchema.parse(row.fact).attempt, cursor: row.cursor };
    },
  };
}
