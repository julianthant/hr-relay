import { z } from "zod";
import { DailyRecordSchema } from "../../../models/dashboard/daily-records.js";
import type { RunResultRecord } from "../../../models/run/result.js";
import type { RunRecord } from "../../../models/run/record.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { retainedRunProtectedBindings } from "../../../models/write-safety/protected-input.js";
import { EidSchema } from "../../../rules/identity/ids.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import type { ReadRecordsCheckpoint, WorkflowRecordsDeclaration } from "../../../workflow-kit/records-declaration.js";

const jobNumber = z.string().regex(/^\d{1,16}$/u);
const nameText = z.string().trim().min(1).max(160);
const schemaHashes = new WeakMap<z.ZodType, ReturnType<typeof deriveSchemaHash>>();
const parsedValue = <T>(schema: z.ZodType<T>, value: unknown) => {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
};

function outputHash(schema: z.ZodType) {
  const known = schemaHashes.get(schema);
  if (known !== undefined) return known;
  const hash = deriveSchemaHash(schema, "output");
  schemaHashes.set(schema, hash);
  return hash;
}

type SubjectCheckpoints = Pick<AuthorityRepositories["runCheckpoints"], "listByRunAttempt">;
type StoredCheckpoint = ReturnType<SubjectCheckpoints["listByRunAttempt"]>[number];

function assertBoundCheckpoint(run: RunRecord, row: StoredCheckpoint) {
  const { workflow, itemId, runId, attempt, descriptorVersion, contractFingerprint } = run.envelope;
  if (row.runId !== runId || row.workflowId !== workflow || row.itemId !== itemId
    || row.attempt !== attempt || row.descriptorVersion !== descriptorVersion
    || row.contractFingerprint !== contractFingerprint) {
    throw new Error("daily-records-checkpoint-identity-mismatch");
  }
}

export function dailyRecordSubject(run: RunRecord, result: RunResultRecord | undefined, checkpoints: SubjectCheckpoints,
  declaration: WorkflowRecordsDeclaration | undefined) {
  const { workflow, itemId, runId, attempt } = run.envelope;
  let records: ReturnType<SubjectCheckpoints["listByRunAttempt"]> | undefined;
  const checkpoint: ReadRecordsCheckpoint = (nodeId, schema) => {
    if (records === undefined) {
      records = checkpoints.listByRunAttempt(workflow, itemId, runId, attempt);
      for (const row of records) {
        assertBoundCheckpoint(run, row);
        if (row.claimGeneration > run.claimGeneration) throw new Error("daily-records-checkpoint-claim-generation");
      }
    }
    const row = records.findLast(candidate => candidate.nodeId === nodeId);
    if (row === undefined) return { state: "absent" };
    if (row.output.schemaHash !== outputHash(schema)) return { state: "older-format" };
    const parsed = parsedValue(schema, row.output.value);
    if (parsed === undefined) throw new Error("daily-records-checkpoint-output-unreadable");
    return { state: "available", value: parsed };
  };
  const protectedSubject = retainedRunProtectedBindings(run).some(({ inputPath }) => inputPath !== "timekeeperName");
  const subject = protectedSubject ? {} : declaration?.subject?.(run, result, checkpoint) ?? {};
  const eid = parsedValue(EidSchema, subject.eid);
  return {
    protectedSubject,
    eid,
    name: parsedValue(nameText, subject.name),
    job: parsedValue(jobNumber, subject.job) ?? null,
    document: DailyRecordSchema.shape.document.parse(subject.document ?? null),
    unavailableReason: eid === undefined ? subject.unavailableReason : undefined,
  };
}
