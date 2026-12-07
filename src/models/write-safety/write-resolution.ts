import { z } from "zod";

export const ParkedWriteResolutionDecisionSchema = z.enum(["present", "absent"]);
export const VerifiedWriteDispositionSchema = z.enum(["committed", "already-present"]);
export const TerminationReceiptDispositionSchema = z.enum([...VerifiedWriteDispositionSchema.options, "operator-asserted"]);
export const DurableWriteDispositionSchema = z.enum(["committed", "observed-present"]);
export const WriteProofSourceSchema = z.enum(["normal-output", "recovery-probe", "operator-attestation", "durable-intent", "live-probe"]);
export const CommittedWriteProofSourceSchema = WriteProofSourceSchema.exclude(["durable-intent", "live-probe"]);
export const AlreadyPresentProofSourceSchema = WriteProofSourceSchema.extract(["live-probe", "durable-intent"]);
export const WriteSubjectIdentifierKindSchema = z.enum(["eid", "kuali-id", "email"]);
export const WriteBindingStateSchema = z.enum(["held", "moved", "not-evaluated"]);
export const WriteCompletionKindSchema = z.enum(["receipt", "save-verify", "upload-verify"]);
