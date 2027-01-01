import type { z } from "zod";
import { ocrSnapshotDigest } from "../../../models/ocr/review.js";
import { ReadSigners } from "../../../models/workflows/oath-upload/read-signers.js";
import { buildApprovedOathSignerInput } from "../../../models/workflows/oath-signature/input.js";
import { defineTask } from "../../../workflow-kit/task.js";

function verifiedSigners({ snapshot, approval, members, preview }: z.output<typeof ReadSigners.input>): boolean {
  if (approval.digest !== ocrSnapshotDigest(snapshot) || members.length !== snapshot.records.length
    || approval.snapshotId !== snapshot.snapshotId || approval.sourceRunId !== snapshot.sourceRunId || approval.revision !== snapshot.revision
    || new Set(members.map(member => member.runId)).size !== members.length) return false;
  return snapshot.records.every((record, index) => {
    const member = members[index], signer = buildApprovedOathSignerInput(approval, record);
    if (member?.state !== "done") return false;
    const result = member.output;
    if (result.emplId !== signer.emplId || result.disposition === "skipped" || result.disposition === "omitted") return false;
    if (signer.signatureDate !== undefined && signer.signatureDate !== result.signatureDate) return false;
    if (result.disposition === "preview") return preview;
    return result.proof.emplId === signer.emplId && result.proof.signatureDate === result.signatureDate;
  });
}

export const readSignersTask = defineTask(ReadSigners, {
  sessions: [], async run({ input, ctx }) {
    if (!verifiedSigners(input)) return ctx.fail("OATH_SIGNERS_UNVERIFIED", "Every approved signer must have a matching successful result.");
    ctx.recordData(Object.entries<unknown>(input.target).map(([field, value]) => ({ direction: "read" as const, field, value })));
    return input.target;
  },
});
