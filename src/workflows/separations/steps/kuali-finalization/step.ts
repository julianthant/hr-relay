import { defineStep } from "../../../../workflow-kit/workflow-definition.js";
import { buildFinalization } from "./kuali-finalization-build.js";
import { KUALI_FINALIZATION_STEP } from "./kuali-finalization-nodes.js";
import { buildKualiFinalizationProof, type FinalizationProof } from "./kuali-finalization-proof.js";

export { buildFinalization } from "./kuali-finalization-build.js";
export {
  SeparationsKualiFinalizationCanonicalInput,
  SeparationsKualiFinalizationInput,
  SeparationsKualiFinalizationResultSchema,
} from "./kuali-finalization-input.js";
export { FINALIZE_NODE, KUALI_FINALIZATION_OMISSION, KUALI_FINALIZATION_STEP } from "./kuali-finalization-nodes.js";

export const separationsKualiFinalizationDefinition = defineStep({
  group: KUALI_FINALIZATION_STEP,
  build: buildFinalization,
  proof: {
    id: "separations-kuali-finalization", order: 4,
    build: (): FinalizationProof => ({
      ...buildKualiFinalizationProof(),
      identity: { matchKey: (input) => `separations-kuali-finalization:${input.documentNumber}:${input.transactionNumber}` },
      presentation: {
        title: (input) => `Kuali ${input.documentNumber} finalization`,
        subtitle: (input) => `${input.employeeName} — ${input.transactionNumber}`,
      },
    }),
  },
});
