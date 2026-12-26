import type { PersonOrgDetail } from "./person-org-detail.js";
import type { Eid } from "../../../../rules/identity/ids.js";
import type { Page } from "playwright";
import type { Clock } from "../../../../rules/time/clock.js";
import type { UcpathStoreDriver } from "../../../../models/ui/ucpath-driver.js";
import { CompensationJobSchema, CompensationSourceSchema } from "../../../../models/ui/ucpath-compensation.js";
import { readPersonOrgDetailForEid } from "./person-org-operation.js";
import { deriveAssignmentDetailsFromCells, isAcceptedHdhDepartment } from "./person-org-assignments.js";
import { readCompensationHistory } from "./compensation-history.js";

export function compensationSourceReader(assertCurrent: () => void, page: Page, clock: Clock): UcpathStoreDriver["readCompensationSource"] {
  return async (input, capture) => {
    assertCurrent();
    const detail = await readPersonOrgDetailForEid(assertCurrent, page, input.emplId);
    assertCurrent();
    const job = selectCompensationJob(detail, input.emplId);
    await capture();
    if (job === undefined) return CompensationSourceSchema.parse({ state: "no-active-job", observedAt: clock.now().toISOString() });
    const history = await readCompensationHistory(assertCurrent, page, job, capture);
    assertCurrent();
    return CompensationSourceSchema.parse({ state: "read", job, history, observedAt: clock.now().toISOString() });
  };
}

export function selectCompensationJob(detail: PersonOrgDetail, emplId: Eid) {
  if (detail.observedEid !== emplId) throw new Error("Compensation Person Org subject differs");
  const active = detail.instances.flatMap(instance => instance.cells.map(deriveAssignmentDetailsFromCells))
    .filter(row => /^(?:A|Active)$/iu.test(row.hrStatus) && isAcceptedHdhDepartment(row.department));
  if (active.length > 1) throw new Error("Compensation employee has multiple active HDH employment records");
  if (active.length === 0) return undefined;
  const assignment = active[0];
  return CompensationJobSchema.parse({ emplId, expectedName: detail.displayedName, emplRecord: assignment.emplRecord,
    positionNumber: assignment.positionNumber, jobCode: assignment.jobCode });
}
