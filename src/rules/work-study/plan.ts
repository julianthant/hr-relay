import type { Assignment } from "../../models/systems/ucpath/read-work-study-assignment.js";
import type { UcpathPayPathRead, UcpathPayPathWorkStudyTarget } from "../../models/ui/ucpath-paypath.js";
import type { WorkStudyPlan } from "../../models/workflows/work-study/read-transaction-plan.js";
import type { WorkStudyInputValue } from "../../models/workflows/work-study/input.js";

export const WORK_STUDY_POSITION_CHANGE_REASON = "JRL";
export const WORK_STUDY_POSITION_POOL = "F";

export function workStudyUsDate(isoDate: string): string {
  const [year, month, day] = isoDate.split("-");
  return `${month}/${day}/${year}`;
}

export function workStudyComments(isoDate: string): string {
  return awardComments(workStudyUsDate(isoDate));
}

function awardComments(date: string) {
  return `Updated pool id to ${WORK_STUDY_POSITION_POOL} per work study award ${date}`;
}

export function planWorkStudyTransaction(input: WorkStudyInputValue, read: UcpathPayPathRead): WorkStudyPlan {
  if (read.emplId !== input.emplId) throw new WorkStudyPlanRefusedError();
  return {
    emplId: input.emplId, name: read.displayedName, effectiveDate: workStudyUsDate(input.effectiveDate),
    positionChangeReason: WORK_STUDY_POSITION_CHANGE_REASON, positionPool: WORK_STUDY_POSITION_POOL,
    comments: workStudyComments(input.effectiveDate), current: read.position,
  };
}

export function reviewedPlan(plan: WorkStudyPlan, assignment: Assignment): WorkStudyPlan {
  if (assignment.emplId !== plan.emplId || assignment.expectedName !== plan.name || assignment.positionNumber !== plan.current.positionNumber
    || assignment.requestedDate !== plan.effectiveDate) throw new WorkStudyPlanRefusedError();
  if (!assignment.correction) return plan;
  const effectiveDate = assignment.hireDate;
  return { ...plan, effectiveDate, comments: awardComments(effectiveDate) };
}

export function workStudyTarget(plan: WorkStudyPlan): UcpathPayPathWorkStudyTarget {
  return {
    emplId: plan.emplId, expectedName: plan.name, positionNumber: plan.current.positionNumber, effectiveDate: plan.effectiveDate,
    positionChangeReason: plan.positionChangeReason, positionPool: plan.positionPool, comments: plan.comments,
  };
}

export class WorkStudyPlanRefusedError extends Error {
  constructor() { super("work-study-read-for-another-employee"); this.name = "WorkStudyPlanRefusedError"; }
}
