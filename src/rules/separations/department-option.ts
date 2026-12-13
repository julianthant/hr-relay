import { z } from "zod";
import type { UcpathJobCell } from "../../models/ui/ucpath-job-summary.js";
import { KualiDepartmentOptionSchema } from "../../models/ui/kuali-separation-finalization.js";

export const DEPARTMENT_OPTION_REFUSAL_CODES = [
  "department-code-unreadable",
  "department-code-not-offered",
  "department-option-ambiguous",
  "department-option-unusable",
] as const;
const DepartmentOptionRefusalCodeSchema = z.enum(DEPARTMENT_OPTION_REFUSAL_CODES);

const DepartmentOptionResolutionSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("resolved"),
    option: KualiDepartmentOptionSchema,
    departmentCode: z.string().regex(/^\d+$/u),
    optionDescription: z.string().min(1),
    ucpathDepartment: z.string().min(1),
    observedOptionCount: z.number().int().positive(),
  }),
  z.strictObject({
    state: z.literal("refused"),
    code: DepartmentOptionRefusalCodeSchema,
    reason: z.string().min(1),
  }),
]);
type DepartmentOptionResolution = z.infer<typeof DepartmentOptionResolutionSchema>;

function cellText(cell: UcpathJobCell): string {
  return cell.state === "present" ? cell.value : `(unreadable: ${cell.reason})`;
}

export function kualiDepartmentOptionCode(option: string): string {
  return /^\s*(\d+)\s*-/u.exec(option)?.[1] ?? "";
}

export function kualiDepartmentOptionDescription(option: string): string {
  return option.replace(/^\s*\d+\s*-\s*/u, "").trim();
}

export function sameDepartmentCode(left: string, right: string): boolean {
  const canonical = (value: string): string | undefined => {
    const trimmed = value.trim();
    if (!/^\d+$/u.test(trimmed)) return undefined;
    return trimmed.replace(/^0+(?=\d)/u, "");
  };
  const a = canonical(left);
  const b = canonical(right);
  return a !== undefined && a === b;
}

export function resolveKualiDepartmentOption(input: Readonly<{
  deptId: UcpathJobCell;
  department: UcpathJobCell;
  observedOptions: readonly string[];
}>): DepartmentOptionResolution {
  const ucpathDepartment = cellText(input.department);
  if (input.deptId.state === "absent") {
    return DepartmentOptionResolutionSchema.parse({
      state: "refused",
      code: "department-code-unreadable",
      reason: `UCPath did not render a Dept ID for this employment (${input.deptId.reason}), and the `
        + `Kuali Department option is keyed by it. The department UCPath did show is `
        + `${JSON.stringify(ucpathDepartment)}; matching on that text instead is the substring tier `
        + "§4a deleted. Refusing to name a department for a real separation record.",
    });
  }
  const code = input.deptId.value.trim();
  if (!/^\d+$/u.test(code)) {
    return DepartmentOptionResolutionSchema.parse({
      state: "refused",
      code: "department-code-unreadable",
      reason: `UCPath rendered ${JSON.stringify(input.deptId.value)} as this employment's Dept ID, `
        + "which is not a numeric department code. Kuali keys every Department option by that code, so "
        + "there is nothing to match on.",
    });
  }

  const matches = input.observedOptions.filter(option => sameDepartmentCode(kualiDepartmentOptionCode(option), code));
  if (matches.length === 0) {
    return DepartmentOptionResolutionSchema.parse({
      state: "refused",
      code: "department-code-not-offered",
      reason: `no Kuali Department option carries UCPath dept id ${JSON.stringify(code)} `
        + `(${JSON.stringify(ucpathDepartment)}). The control offered `
        + `${String(input.observedOptions.length)}: ${JSON.stringify(input.observedOptions)}. `
        + "Refusing to guess one by name — a wrong department on a filed separation is invisible to "
        + "everyone downstream.",
    });
  }
  if (matches.length > 1) {
    return DepartmentOptionResolutionSchema.parse({
      state: "refused",
      code: "department-option-ambiguous",
      reason: `${String(matches.length)} Kuali Department options carry UCPath dept id `
        + `${JSON.stringify(code)}: ${JSON.stringify(matches)}. One dept id names one department, so a `
        + "control offering it twice is a control this run does not understand.",
    });
  }

  return resolveMatchedOption(matches[0] ?? "", code, ucpathDepartment, input.observedOptions.length);
}

function resolveMatchedOption(
  option: string, code: string, ucpathDepartment: string, observedOptionCount: number,
): DepartmentOptionResolution {
  const parsed = KualiDepartmentOptionSchema.safeParse(option);
  if (!parsed.success) {
    return DepartmentOptionResolutionSchema.parse({
      state: "refused",
      code: "department-option-unusable",
      reason: `the Kuali Department option for dept id ${JSON.stringify(code)} is `
        + `${JSON.stringify(option)}, which cannot be staged as a form value: `
        + `${parsed.error.issues.map((issue) => issue.message).join("; ")}.`,
    });
  }
  const optionDescription = kualiDepartmentOptionDescription(option);
  if (optionDescription.length === 0) {
    return DepartmentOptionResolutionSchema.parse({
      state: "refused",
      code: "department-option-unusable",
      reason: `the Kuali Department option for dept id ${JSON.stringify(code)} is `
        + `${JSON.stringify(option)} — a code with no department name after it. An option a human `
        + "cannot read at the gate is not one this run will stage.",
    });
  }

  return DepartmentOptionResolutionSchema.parse({
    state: "resolved",
    option: parsed.data,
    departmentCode: kualiDepartmentOptionCode(option),
    optionDescription,
    ucpathDepartment,
    observedOptionCount,
  });
}
