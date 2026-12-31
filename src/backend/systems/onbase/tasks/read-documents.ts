import { OnbaseLookupDocuments } from "../../../../models/systems/onbase/read-documents.js";
import { JsonValueSchema } from "../../../../rules/validation/canonical-json.js";
import { defineTask } from "../../../../workflow-kit/task.js";
import { onbaseDriver } from "../driver-declaration.js";

export const lookupDocumentsTask = defineTask(onbaseDriver, OnbaseLookupDocuments, {
  sessions: [{ system: "onbase", access: "read", session: "reuse-worker", exclusive: true }],
  async run({ input, ctx }) {
    const result = OnbaseLookupDocuments.output.parse(await ctx.driver.lookupDocuments(input));
    ctx.recordData(Object.entries(result).map(([field, value]) => ({ direction: "read" as const, field, value: JsonValueSchema.parse(value) })));
    return result;
  },
});
