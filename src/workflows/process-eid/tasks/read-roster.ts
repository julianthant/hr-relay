import { ReadProcessEidRoster } from "../../../models/workflows/process-eid/read-roster.js";
import { defineTask } from "../../../workflow-kit/task.js";
export const readRosterTask = defineTask(ReadProcessEidRoster, {
  sessions: [],
  async run({ input, ctx }) { ctx.signal.throwIfAborted();
    ctx.recordData(Object.entries(input.roster).map(([field, value]) => ({ direction: "read" as const, field, value })));
    return input.roster; },
});
