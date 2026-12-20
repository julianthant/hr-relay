import { ReadSkippedOathSignature } from "../../../models/workflows/oath-signature/read-skipped-signature.js";
import { defineTask } from "../../../workflow-kit/task.js";

export const readSkippedSignatureTask = defineTask(ReadSkippedOathSignature, {
  sessions: [], async run({ input, ctx }) {
    const output = { ...input, disposition: "skipped" as const };
    ctx.recordData(Object.entries<unknown>(output).map(([field, value]) => ({ direction: "read" as const, field, value })));
    return output;
  },
});
