import { I9LookupError, I9ReadSection2Signer, I9SignerOutputSchema } from "../../../../models/systems/i9/read-section2-signer.js";
import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import { defineTask } from "../../../../workflow-kit/task.js";
import { i9Driver } from "../driver-declaration.js";

export const readSection2SignerTask = defineTask(i9Driver, I9ReadSection2Signer, {
  screenshots: "task",
  sessions: [{ system: "i9", access: "read", session: "reuse-worker" }],
  async run({ input: { firstName, lastName, ssn }, ctx }) {
    ctx.signal.throwIfAborted();
    let output;
    try {
      output = I9SignerOutputSchema.parse(await ctx.driver.readSection2Signer({ firstName, lastName, ...(ssn === undefined ? {} : { ssn }) }));
    } catch (error) {
      ctx.signal.throwIfAborted();
      const code = error instanceof I9LookupError ? error.code : "I9_LOOKUP_FAILED";
      return ctx.fail(code, ERROR_CATALOG[code].text, { cause: error });
    }
    ctx.signal.throwIfAborted();
    ctx.recordData(Object.entries(output).map(([field, value]) => ({ direction: "read" as const, field, value })));
    await ctx.captureScreenshot();
    ctx.signal.throwIfAborted();
    return output;
  },
});
