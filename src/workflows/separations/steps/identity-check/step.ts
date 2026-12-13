import { defineStep } from "../../../../workflow-kit/workflow-definition.js";
import { buildIdentity, readJobs, resolveSubject } from "./identity-check-build.js";
import { IDENTITY_CHECK_STEP } from "./identity-check-keys.js";
import { buildIdentityCheckProof, type IdentityCheckProof } from "./identity-check-proof.js";

export { buildIdentity, readJobs, resolveSubject } from "./identity-check-build.js";
export { SeparationsIdentityCheckCanonicalInput } from "./identity-check-input.js";
export {
  APPROVAL_NODE,
  COMPARISON_NODE,
  DEPARTMENT_NODE,
  EMPLOYMENT_NODE,
  GATE_NODE,
  JOB_SUMMARY_NODE,
  NAME_SEARCH_NODE,
  SUBJECT_NODE,
} from "./identity-check-keys.js";
export { IDENTITY_CHECK_OMISSION, IDENTITY_REVIEW_OMISSION } from "./identity-check-omission.js";

export const separationsIdentityCheckDefinition = defineStep({
  group: IDENTITY_CHECK_STEP,
  build: buildIdentity,
  resolveSubject,
  readJobs,
  proof: {
    id: "separations-identity-check", order: 2,
    build: (): IdentityCheckProof => ({
      ...buildIdentityCheckProof(),
      identity: { matchKey: (input) => `separations-identity:${input.documentNumber}:${input.emplId}` },
      presentation: {
        title: (input) => `${input.employeeName} (${input.emplId})`,
        subtitle: (input) => `Separation document ${input.documentNumber}`,
      },
    }),
  },
});
