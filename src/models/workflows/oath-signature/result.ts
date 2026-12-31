import type { RunPreviewResult, RunResultRecord } from "../../run/result.js";
import { delegationPreview } from "../../workflow/dry-run.js";
import { z } from "zod";
import { EidSchema, DateOnlySchema } from "../../../rules/identity/ids.js";
import { UcpathStageOathSignature } from "../../systems/ucpath/stage-oath-signature.js";
import { OathProofSchema } from "../../systems/ucpath/oath-signature.js";
import { VerifiedWriteDispositionSchema } from "../../write-safety/write-resolution.js";

export const OathSkipReasonSchema = z.enum(["no-crm-record", "oath-not-signed"]);

export const OathSignatureResultSchema = Object.defineProperty(z.discriminatedUnion("disposition", [
  z.strictObject({ disposition: VerifiedWriteDispositionSchema, emplId: EidSchema, signatureDate: DateOnlySchema, proof: OathProofSchema }),
  z.strictObject({ disposition: z.literal("skipped"), emplId: EidSchema, reason: OathSkipReasonSchema }),
  z.strictObject({ disposition: z.literal("preview"), emplId: EidSchema, signatureDate: DateOnlySchema }),
  z.strictObject({ disposition: z.literal("omitted"), emplId: EidSchema, step: z.literal("signature-save") }),
]), delegationPreview, {
  value: (preview: RunPreviewResult, result: RunResultRecord) => signatureBranch(preview, result) !== undefined,
});

function signatureEvidence(result: RunResultRecord, id: string) {
  const dependency = result.dependencies.find(entry => entry.nodeId === id);
  if (dependency?.state !== "resolved") return;
  const key = dependency.checkpoint;
  if (key.runId === result.runId && key.attempt === result.attempt && key.workflowId === result.workflowId
    && dependency.contractFingerprint === result.contractFingerprint && dependency.descriptorVersion === result.descriptorVersion) return key;
}

function preparedSignature(outcome: Extract<RunPreviewResult["steps"][number], { state: "transaction-preview" }>["preview"]["outcome"]) {
  if (outcome.state === "already-present") return { state: "previewed" as const };
  if (outcome.subject.state !== "match") return;
  const profile = UcpathStageOathSignature.output.safeParse(outcome.prepare.value).data?.profile;
  if (profile?.observation !== "staged" || profile.dates.length !== 1 || profile.dates[0] === undefined) return;
  return { state: "previewed" as const, date: { label: "Proposed oath date", value: profile.dates[0] } };
}

function provedSkip(result: RunResultRecord) {
  const plan = signatureEvidence(result, "signature-plan");
  const outcome = signatureEvidence(result, "skipped-signature");
  if (plan && outcome && plan.itemId === outcome.itemId && plan.claimGeneration === outcome.claimGeneration) return { state: "skipped" as const };
}

export function signatureBranch(preview: RunPreviewResult, result: RunResultRecord) {
  if (preview.kind !== "dry-run-preview" || preview.coverage.state !== "full") return;
  const steps = new Map(preview.steps.map(step => [String(step.nodeId), step]));
  if (steps.size !== preview.steps.length) return;
  const save = steps.get("signature-save");
  const skipped = steps.get("skipped-signature");
  const unselected = (step: typeof save) => step?.state === "not-run" && step.reason === "branch-not-selected";
  const exercised = (id: string) => steps.get(id)?.state === "exercised";
  const ready = ["signer-employment", "employment-plan", "signature-profile"];
  if (!["crm-witness", "signature-plan", "signer-route"].every(exercised)) return;
  if (save?.state === "transaction-preview") {
    if (save.preview.nodeId !== save.nodeId || !unselected(skipped) || !ready.every(exercised)) return;
    return preparedSignature(save.preview.outcome);
  }
  if (!unselected(save) || skipped?.state !== "exercised" || !ready.every(id => unselected(steps.get(id)))) return;
  return provedSkip(result);
}
