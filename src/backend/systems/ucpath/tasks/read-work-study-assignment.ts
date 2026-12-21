import { UcpathPayPathRefusedError } from "../../../../models/ui/ucpath-paypath.js";
import { ReadWorkStudyAssignment } from "../../../../models/systems/ucpath/read-work-study-assignment.js";
import { activeAssignment, resolveWorkStudyDate } from "../../../../rules/work-study/eligibility.js";
import { workStudyPrewriteVerdict } from "../../../../rules/work-study/transaction-verdict.js";
import { defineTask } from "../../../../workflow-kit/task.js";
import { ucpathDriver } from "../driver-declaration.js";
import { readWorkStudyVerdict } from "../work-study-findings.js";

export const readWorkStudyAssignmentTask = defineTask(ucpathDriver, ReadWorkStudyAssignment, {
  sessions: [{ system: "ucpath", access: "read", session: "reuse-worker" }],
  async run({ input, ctx }) {
    ctx.signal.throwIfAborted();
    const { emplId, expectedName, positionNumber, effectiveDate: requestedDate } = input;
    const org = await ctx.driver.searchPersonOrg({ kind: "by-eid", emplId }, "work-study");
    ctx.signal.throwIfAborted();
    const job = activeAssignment(org.results, input);
    if (!job || org.selection.status !== "resolved") {
      return ctx.fail("work-study-assignment", "UCPath did not confirm one active employment record for the reviewed employee and position.");
    }
    const check = await ctx.driver.checkWorkStudyDate({ ...input, emplRecord: job.emplRecord }).catch((cause: unknown) => {
      if (ctx.signal.aborted || !(cause instanceof UcpathPayPathRefusedError)) throw cause;
      return ctx.fail("work-study-assignment", "PayPath did not verify the reviewed job and date before submission.", { cause });
    });
    ctx.signal.throwIfAborted();
    const fail = (...args: Parameters<typeof ctx.fail>): never => {
      if (check.alert !== undefined) ctx.recordData({ direction: "read", field: "alertText", value: check.alert });
      return ctx.fail(...args);
    };
    if (check.emplRecord !== job.emplRecord) return fail("work-study-assignment", "PayPath opened a different employment record.");
    const date = resolveWorkStudyDate(requestedDate, job.hireDate, check);
    if (!date) return fail("work-study-date", "UCPath did not confirm the hire date for this assignment. Review the date before filing.");
    if (date.correction) {
      const original = await readWorkStudyVerdict(ctx.driver, input, workStudyPrewriteVerdict, fail);
      ctx.signal.throwIfAborted();
      if (original.state !== "absent") return fail("work-study-date", "The original transaction is unresolved. Check UCPath before filing.");
    }
    const proof = { emplId, expectedName, positionNumber, requestedDate, emplRecord: check.emplRecord, observedAt: check.observedAt, ...date };
    ctx.recordData(Object.entries(proof).map(([field, value]) => ({ direction: "read" as const, field, value })));
    return proof;
  },
});
