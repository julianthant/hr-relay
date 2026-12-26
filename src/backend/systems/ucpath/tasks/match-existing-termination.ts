import { defineTask } from "../../../../workflow-kit/task.js";
import { UcpathMatchExistingTermination } from "../../../../models/systems/ucpath/match-existing-termination.js";
import { LocalDateSchema } from "../../../../rules/identity/ids.js";
import type { UcpathJobSummaryRead } from "../../../../models/ui/ucpath-job-summary.js";
import { directIdentifierDisplay } from "../../../../rules/redaction/redaction.js";
import { holdsTerminationFiling, type UcpathTerminationTarget } from "../../../../models/ui/ucpath-smart-hr-termination.js";
import { ucpathDriver } from "../driver-declaration.js";
import { firstDisagreeingName, ucpathTerminationVerdict } from "../termination-verdict.js";

function matchesPosition(read: UcpathJobSummaryRead, target: UcpathTerminationTarget) {
  if (read.state !== "read" || read.summary.emplId !== target.emplId) return false;
  const rows = read.summary.jobRows.filter(row => row.emplRecord === target.emplRecord);
  const [row] = rows;
  if (rows.length !== 1 || row?.positionNumber.state !== "present" || row.positionNumber.value !== target.positionNumber) return false;
  const typed = target.typedJob;
  return typed === undefined || (row.jobCode.state === "present" && row.jobCode.value === typed.payrollTitleCode
    && row.deptId.state === "present" && row.deptId.value === typed.departmentCode
    && (row.hrStatus.state === "present" ? row.hrStatus.value : "Not shown") === typed.hrStatus);
}

export const matchExistingTerminationTask = defineTask(ucpathDriver, UcpathMatchExistingTermination, {
  sessions: [{ system: "ucpath", access: "read", session: "reuse-worker" }],
  async run({ input, ctx }) {
    const scan = await ctx.driver.scanTerminationTransactions({ emplId: input.emplId, effectiveDate: input.effectiveDate });
    const disagreeing = firstDisagreeingName(scan, input.expectedName);
    if (disagreeing !== undefined) {
      return ctx.fail(
        "subject-mismatch",
        `UCPath returned a transaction for ${directIdentifierDisplay(disagreeing)} while the run named `
        + `${directIdentifierDisplay(input.expectedName)}; an absence read off the wrong person's transaction `
        + "list is not evidence about this one",
        { subject: input.emplId },
      );
    }
    const pending = scan.state === "read" ? scan.rows.some(holdsTerminationFiling) : scan.reason === "PENDING_TERMINATIONS";
    const hold = pending
      ? "PENDING_TERMINATIONS" : input.positionNumber === undefined ? "TERMINATION_POSITION_UNPROVEN" : undefined;
    let verdict = hold === undefined ? ucpathTerminationVerdict(input, scan)
      : { state: "unknown" as const, reason: hold, observedAt: scan.observedAt };
    if (verdict.state === "absent") {
      const [month, day, year] = input.effectiveDate.split("/");
      const asOf = LocalDateSchema.parse(`${year}-${month}-${day}`);
      const refused = { state: "unknown" as const, reason: "TERMINATION_POSITION_UNPROVEN", observedAt: scan.observedAt };
      try {
        const read = await ctx.driver.readJobSummary({ emplId: input.emplId, asOf });
        if (!matchesPosition(read, input)) verdict = refused;
      } catch (error) {
        if (ctx.signal.aborted) throw error;
        verdict = refused;
      }
    }
    ctx.recordData([
      { direction: "read", field: "state", value: verdict.state },
      { direction: "read", field: "emplId", value: input.emplId },
      { direction: "read", field: "effectiveDate", value: input.effectiveDate },
    ]);
    return verdict;
  },
});
