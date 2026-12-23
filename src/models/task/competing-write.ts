import { z } from "zod";
import { NodeIdSchema, type NodeId } from "../../rules/identity/ids.js";

export type CompetingWrite<Input, Proof> = Readonly<{
  sourceNode: NodeId;
  businessKeyPrefix: (proof: Proof) => string;
  matches: (input: Input, proof: Proof) => boolean;
  missingSource: string;
  conflict: string;
}>;

export type EarlierWriteEvidence = Readonly<{ idempotencyKey: string; storedInputs: readonly unknown[]; subjectNameMatches: boolean | undefined }>;

export type OneOpenWrite<Input> = Readonly<{
  sourceNode: NodeId;
  mayBeSameSubject: (input: Input, earlier: EarlierWriteEvidence) => boolean;
}>;

export const RuntimeFunctionSchema = z.custom<(...args: never[]) => unknown>(
  (value) => typeof value === "function",
  "expected a function",
);

export const CompetingWriteSchema = z.strictObject({
  sourceNode: NodeIdSchema, businessKeyPrefix: RuntimeFunctionSchema, matches: RuntimeFunctionSchema,
  missingSource: z.string().min(1), conflict: z.string().min(1),
});

export const OneOpenWriteSchema = z.strictObject({ sourceNode: NodeIdSchema, mayBeSameSubject: RuntimeFunctionSchema });
