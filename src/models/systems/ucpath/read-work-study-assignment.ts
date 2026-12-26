import { z } from "zod";
import { EidSchema, FingerprintSchema, IsoInstantSchema, taskId } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { UcpathPayPathWorkStudyTargetSchema } from "../../ui/ucpath-paypath.js";
import { UcpathUsDateSchema } from "../../ui/ucpath-smart-hr-termination.js";
import { UcpathReadPayPathPosition } from "./read-paypath-position.js";

export const DATE_REVIEW = "review-work-study-date";
export const WorkStudyDateDecision = z.strictObject({
  decision: z.literal("continue"), evidenceDigest: FingerprintSchema,
});
export const AssignmentSchema = z.strictObject({
  emplId: EidSchema, emplRecord: z.string().regex(/^\d+$/u),
  positionNumber: z.string().min(1), requestedDate: UcpathUsDateSchema, hireDate: UcpathUsDateSchema,
  expectedName: z.string().trim().min(1), observedAt: IsoInstantSchema, correction: z.boolean(),
  source: z.enum(["active-assignment", "paypath-alert", "job-history"]),
});
export type Assignment = z.output<typeof AssignmentSchema>;

export const ReadWorkStudyAssignment = defineTaskContract({
  id: taskId("ucpath/read-work-study-assignment"), title: "Check active employment and PayPath date", effect: "read",
  input: UcpathPayPathWorkStudyTargetSchema.extend({ preview: z.boolean() }), output: AssignmentSchema, errorCodes: ["work-study-date", "work-study-assignment", "subject-mismatch"],
  subject: { kind: "none", reason: "Person Org and PayPath independently verify the typed employee and reviewed assignment." },
  freshness: { defaultMaxAgeMs: 0, defaultOverride: "forbidden" }, provenance: { default: "live" },
  scenarios: ["work-study/planned-transaction"],
  example: { emplId: UcpathReadPayPathPosition.example.emplId, emplRecord: "0",
    positionNumber: UcpathReadPayPathPosition.example.position.positionNumber, expectedName: "Lee, Jordan",
    requestedDate: "08/03/2026", hireDate: "07/01/2026", correction: false, source: "active-assignment", observedAt: "2026-08-03T18:00:00.000Z" },
});
