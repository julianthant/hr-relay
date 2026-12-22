import type { z } from "zod";
import type { DailyRecord } from "../models/dashboard/daily-records.js";
import type { RunRecord } from "../models/run/record.js";
import type { RunResultRecord } from "../models/run/result.js";
import type { RunEvidenceReceipt } from "../models/trust/evidence.js";
import type { AnyWorkflowDescriptor } from "./workflow.js";

export type RecordsSubject = {
  eid?: string | null | undefined;
  name?: string | null | undefined;
  job?: NonNullable<DailyRecord["job"]> | undefined;
  document?: DailyRecord["document"] | undefined;
  unavailableReason?: DailyRecord["unavailableReason"] | undefined;
};

type RecordsCheckpointRead<Value> = { state: "available"; value: Value } | { state: "absent" } | { state: "older-format" };
export type ReadRecordsCheckpoint = <Value>(node: string, schema: z.ZodType<Value>) => RecordsCheckpointRead<Value>;

type Action = RunEvidenceReceipt["actions"][number];
export type RecordsUploadProof = Readonly<{
  taskId: Action["taskId"];
  system: NonNullable<Action["proved"]>["system"];
  ownsSystem?: true;
}>;

export type WorkflowRecordsDeclaration = Readonly<{
  lookupIdentityVerified?: (run: RunRecord) => boolean;
  subject?: (run: RunRecord, result: RunResultRecord | undefined, checkpoint: ReadRecordsCheckpoint, verifiedIdentity: (eid: string) => boolean) => RecordsSubject;
  members?: readonly Readonly<{ workflow: string; edge: string; group?: string }>[];
  reviewRecords?: Readonly<{ document: (sourcePage: number | null | undefined) => DailyRecord["document"] }>;
  representedRecord?: (input: unknown) => Readonly<{ runId: string; recordId: string }> | undefined;
  upload?: RecordsUploadProof;
}>;

export type WorkflowRecords = Readonly<{
  of: (workflowId: string) => WorkflowRecordsDeclaration | undefined;
  resolve: (workflowId: string) => AnyWorkflowDescriptor | undefined;
  edges: readonly Readonly<{ owner: string; member: string; edge: string; group: string }>[];
  uploads: readonly RecordsUploadProof[];
  workbooks: readonly DailyRecord["workflowId"][];
}>;
