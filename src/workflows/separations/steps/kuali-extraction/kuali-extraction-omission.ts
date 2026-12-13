import { z } from "zod";
import { KualiDocumentNumberSchema } from "../../../../models/ui/kuali-document-identity.js";
import { parseKualiFormDate, type KualiDateField } from "../../../../models/ui/kuali-separation-document.js";
import type { StepManualDeclaration } from "../../../../models/workflow/step-omission.js";
import { KUALI_TERMINATION_TYPE_BLANK_OPTION, KUALI_TERMINATION_TYPE_OPTIONS, resolveTerminationType } from "../../../../rules/separations/index.js";
import { planSeparationDates } from "../../../../rules/separations/separation-dates.js";
import { ACTION_NODE, DOCUMENT_NODE, PLAN_NODE, TERMINATION_TYPE_NODE } from "./kuali-extraction-nodes.js";

const KualiExtractionFactsSchema = z.strictObject({
  employeeName: z.string().min(1),
  lastDayWorked: z.string().min(1),
  separationDate: z.string().min(1),
  terminationType: z.string().min(1),
});

const RunDocumentSchema = z.looseObject({ documentNumber: KualiDocumentNumberSchema });

const typedDate = (raw: string): KualiDateField => {
  const value = parseKualiFormDate(raw);
  if (value === null) throw new Error(`kuali-extraction omission date ${JSON.stringify(raw)} is not a real MM/DD/YYYY day`);
  return { state: "present", raw, value };
};

export const KUALI_EXTRACTION_OMISSION: StepManualDeclaration = {
  form: {
    fields: [
      { key: "employeeName", label: "Employee name", kind: "text", help: "As on the Kuali document, Last, First." },
      { key: "lastDayWorked", label: "Last day worked", kind: "us-date" },
      { key: "separationDate", label: "Separation date", kind: "us-date" },
      { key: "terminationType", label: "Termination type", kind: "enum", values: KUALI_TERMINATION_TYPE_OPTIONS.filter(option => option !== KUALI_TERMINATION_TYPE_BLANK_OPTION) },
    ],
  },
  produces: {
    [PLAN_NODE]: ({ facts, scope, assertedAt }) => {
      const typed = KualiExtractionFactsSchema.parse(facts);
      const resolution = planSeparationDates({
        documentNumber: RunDocumentSchema.parse(scope.input).documentNumber,
        employeeName: { state: "present", value: typed.employeeName },
        lastDayWorked: typedDate(typed.lastDayWorked),
        separationDate: typedDate(typed.separationDate),
        observedAt: assertedAt,
      });
      if (resolution.state === "refused") throw new Error(`kuali-extraction omission refused (${resolution.code}): ${resolution.reason}`);
      return resolution.plan;
    },
    [TERMINATION_TYPE_NODE]: ({ facts }) => {
      const typed = KualiExtractionFactsSchema.parse(facts);
      const resolution = resolveTerminationType(typed.terminationType);
      if (resolution.state === "refused") throw new Error(`kuali-extraction omission refused (${resolution.code}): ${resolution.reason}`);
      return {
        terminationType: resolution.terminationType,
        classification: resolution.classification,
        template: resolution.template,
        reasonCode: resolution.reasonCode,
        observedOptionCount: KUALI_TERMINATION_TYPE_OPTIONS.length,
      };
    },
  },
  skips: [ACTION_NODE, DOCUMENT_NODE],
};
