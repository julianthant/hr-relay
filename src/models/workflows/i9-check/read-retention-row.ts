import { z } from "zod";
import { taskId } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { I9EmploymentCandidatesSchema } from "./read-employment-candidates.js";
import { I9CheckCanonicalInput } from "./input.js";
import { I9_CHECK_TASK_POLICY, I9CheckRowSchema, I9IdentitySchema } from "./check.js";

export const ReadRetentionRow = defineTaskContract({
  ...I9_CHECK_TASK_POLICY, id: taskId("workflow:i9-check/read-retention-row"), title: "Match roster and derive retention",
  input: z.strictObject({ input: I9CheckCanonicalInput, initial: I9IdentitySchema, candidates: I9EmploymentCandidatesSchema.optional() }),
  output: z.strictObject({ identity: I9IdentitySchema, row: I9CheckRowSchema })
    .refine(({ identity, row }) => identity.status === "found"
      ? row.foundInUcpath === "Yes" && row.ucpathEmplId === identity.eid
      : row.foundInUcpath === (identity.status === "ambiguous" ? "Ambiguous in UCPath" : "Not found in UCPath")
        && row.ucpathEmplId === "" && row.action === "",
    "The retention row must agree with the UCPath identity outcome"),
  example: { identity: { status: "not-found", candidateCount: 0 }, row: {
    recordId: "record-1", employeeName: "Example, Person", ppsEid: "", ucpathEmplId: "", hireDate: "",
    separationDate: "", foundInUcpath: "Not found in UCPath", action: "", reviewerName: "Example Reviewer", notes: "No UCPath match; review manually.",
  } },
});
