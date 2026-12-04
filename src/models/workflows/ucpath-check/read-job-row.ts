import { z } from "zod";
import { EidSchema, taskId } from "../../../rules/identity/ids.js";
import { SearchPersonOrgOutputSchema, UcpathCandidateSchema } from "../../systems/ucpath/search-person-org.js";
import { defineTaskContract } from "../../task/task-contract.js";

export const UcpathCheckInput = z.strictObject({ emplId: EidSchema, checkKind: z.literal("job-row") });
export type UcpathCheckInputValue = z.output<typeof UcpathCheckInput>;

const observedDate = z.string().regex(/^\d{2}\/\d{2}\/\d{4}$/u).refine(date => {
  const [month, day, year] = date.split("/");
  return z.iso.date().safeParse(`${year}-${month}-${day}`).success;
});
export const UcpathCheckTerminationDate = z.union([observedDate, z.literal("None")]);
export const UcpathCheckUnresolvedPerson = [
  z.strictObject({ state: z.literal("not-found") }),
  z.strictObject({ state: z.literal("multiple-matches") }),
] as const;
export const UcpathCheckResultSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("found"), jobStatus: UcpathCandidateSchema.shape.employeeStatus, terminationDate: UcpathCheckTerminationDate }),
  ...UcpathCheckUnresolvedPerson,
]);

export const ReadUcpathCheckJobRow = defineTaskContract({
  id: taskId("workflow:ucpath-check/read-job-row"),
  title: "Read current job row",
  effect: "read",
  input: z.strictObject({ emplId: EidSchema, search: SearchPersonOrgOutputSchema }),
  output: UcpathCheckResultSchema,
  errorCodes: ["INCONSISTENT_INPUTS"],
  subject: { kind: "none", reason: "pure fold verifies the requested EID against the Person Org search" },
  freshness: { defaultMaxAgeMs: Infinity, defaultOverride: "forbidden" },
  provenance: { default: "derived" },
  scenarios: ["ucpath-check/job-row"],
  example: { state: "found", jobStatus: "active", terminationDate: "None" },
});
