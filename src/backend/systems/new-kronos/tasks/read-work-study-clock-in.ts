import { ReadWorkStudyClockIn } from "../../../../models/systems/new-kronos/read-work-study-clock-in.js";
import { NewKronosTimecardReadSchema } from "../../../../models/ui/new-kronos-timecard.js";
import { dateApproved, monthWindow, verifiedClockIn } from "../../../../rules/work-study/eligibility.js";
import { defineTask } from "../../../../workflow-kit/task.js";
import { newKronosDriver } from "../driver-declaration.js";

export const readWorkStudyClockInTask = defineTask(newKronosDriver, ReadWorkStudyClockIn, {
  sessions: [{ system: "new-kronos", access: "read", session: "reuse-worker" }],
  async run({ input: { assignment, approval }, ctx }) {
    ctx.signal.throwIfAborted();
    if (!dateApproved(assignment, approval)) return ctx.fail("work-study-date", "The reviewed date or employment record changed. Review the assignment again.");
    const window = monthWindow(assignment.observedAt);
    const observed = await ctx.driver.readSeparationTimecard({ employeeId: assignment.emplId, ...window }).catch((cause: unknown) => {
      if (ctx.signal.aborted) throw cause;
      return ctx.fail("work-study-clock-in", "New Kronos could not verify the employee and complete timecard range.", { cause });
    });
    const read = NewKronosTimecardReadSchema.safeParse(observed);
    ctx.signal.throwIfAborted();
    const punchDate = read.success ? verifiedClockIn(assignment, read.data) : undefined;
    if (!punchDate) return ctx.fail("work-study-clock-in", "New Kronos did not verify an In punch for this employee this Pacific month on or after the hire and effective dates.");
    const proof = { ...window, punchDate };
    ctx.recordData(Object.entries(proof).map(([field, value]) => ({ direction: "read" as const, field, value })));
    return proof;
  },
});
