import { z } from "zod";
import {
  KualiTimekeeperNameSchema,
} from "./kuali-document-identity.js";
import {
  KUALI_BLANK_OPTION_TEXT,
  KualiFinalPayChoiceSchema,
  KualiFormDateSchema,
  KualiTransactionNumberSchema,
} from "./kuali-separation-document.js";
import type { KualiFinalPayChoice } from "./kuali-separation-document.js";
function kualiFormText(max: number, label: string) {
  return z.string()
    .min(1)
    .max(max)
    .regex(/^[\x20-\x7E]+$/u, `${label} must be printable ASCII`)
    .refine((value) => value === value.trim(), `${label} may not be whitespace-padded`);
}

export const KualiDepartmentOptionSchema = kualiFormText(160, "a Kuali department option")
  .refine(
    (value) => value !== KUALI_BLANK_OPTION_TEXT,
    `Kuali's blank sentinel ${JSON.stringify(KUALI_BLANK_OPTION_TEXT)} is an UNSET field, never a department`,
  );

export const KualiPayrollTitleCodeSchema = kualiFormText(32, "a Kuali payroll title code");
export const KualiPayrollTitleSchema = kualiFormText(160, "a Kuali payroll title");

export const KualiFinalizationCommentsSchema = z.string()
  .min(1)
  .max(4000)
  .refine((value) => value === value.trim(), "Kuali comments may not be whitespace-padded");

export const KualiFinalizationVariablesSchema = z.strictObject({
  department: KualiDepartmentOptionSchema,
  payrollTitleCode: KualiPayrollTitleCodeSchema,
  payrollTitle: KualiPayrollTitleSchema,
  timekeeperName: KualiTimekeeperNameSchema,

  lastDayWorked: KualiFormDateSchema,
  separationDate: KualiFormDateSchema,
  terminationEffectiveDate: KualiFormDateSchema,
  transactionNumber: KualiTransactionNumberSchema,
  timekeeperComments: KualiFinalizationCommentsSchema,
  observedExistingComments: z.string().max(4000),
});
export type KualiFinalizationVariables = z.infer<typeof KualiFinalizationVariablesSchema>;

export const KUALI_FINALIZATION_ASSERTIONS = Object.freeze({
  requestAcknowledged: true,
  submittedTerminationTemplate: true,
  finalPay: "does-not-need-final-pay-student",
} as const satisfies Readonly<{
  requestAcknowledged: boolean;
  submittedTerminationTemplate: boolean;
  finalPay: KualiFinalPayChoice;
}>);

export const KualiFinalizationFieldsSchema = z.strictObject({
  department: KualiDepartmentOptionSchema,
  payrollTitleCode: KualiPayrollTitleCodeSchema,
  payrollTitle: KualiPayrollTitleSchema,
  requestAcknowledged: z.boolean(),
  timekeeperName: KualiTimekeeperNameSchema,
  lastDayWorked: KualiFormDateSchema,
  separationDate: KualiFormDateSchema,
  terminationEffectiveDate: KualiFormDateSchema,
  submittedTerminationTemplate: z.boolean(),
  transactionNumber: KualiTransactionNumberSchema,
  finalPay: KualiFinalPayChoiceSchema,
  timekeeperComments: KualiFinalizationCommentsSchema,
});
export type KualiFinalizationFields = z.infer<typeof KualiFinalizationFieldsSchema>;
