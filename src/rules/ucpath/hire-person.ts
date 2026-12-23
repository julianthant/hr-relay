import { z } from "zod";
import type { EarlierWriteEvidence } from "../../models/task/competing-write.js";
import { ucpathHireKey, type UcpathHireFinding, type UcpathHireQuery, type UcpathHireScan } from "../../models/ui/ucpath-hire.js";

const StoredHireSchema = z.object({ hire: z.object({
  emplId: z.string().nullable(),
  employee: z.object({ firstName: z.string(), lastName: z.string(), dob: z.string(), email: z.string(), ssn: z.string().nullable(),
    effectiveDate: z.string(), positionNumber: z.string() }),
}) });
type HirePerson = z.infer<typeof StoredHireSchema>["hire"];

export const normalizedHireName = (value: string): string => value.trim().replace(/\s+/gu, " ").toLowerCase();
const personName = ({ employee }: HirePerson) => normalizedHireName(`${employee.firstName} ${employee.lastName}`);

function isSameHirePerson(left: HirePerson, right: HirePerson): boolean {
  return left.emplId !== null && left.emplId === right.emplId
    || left.employee.ssn !== null && left.employee.ssn === right.employee.ssn
    || left.employee.email.toLowerCase() === right.employee.email.toLowerCase()
    || left.employee.dob === right.employee.dob && personName(left) === personName(right);
}

export function mayBeSameHirePerson(input: UcpathHireQuery, { idempotencyKey, storedInputs, subjectNameMatches }: EarlierWriteEvidence): boolean {
  const [system, email, effectiveDate, positionNumber] = idempotencyKey.split("|");
  const stored = storedInputs.flatMap(value => {
    const parsed = StoredHireSchema.safeParse(value);
    return parsed.success ? [parsed.data.hire] : [];
  }).filter(({ employee }) => employee.email.toLowerCase() === email && employee.effectiveDate === effectiveDate
    && employee.positionNumber === positionNumber);
  if (stored.length > 0) return stored.some(earlier => isSameHirePerson(input, earlier));
  if (system !== ucpathHireKey(input).split("|")[0] || !email || subjectNameMatches === undefined) return true;
  return subjectNameMatches || email === input.employee.email.toLowerCase();
}

export function otherHireTransactions({ employee }: Pick<UcpathHireQuery, "employee">, emplIds: readonly string[],
  scan: UcpathHireScan): UcpathHireFinding[] {
  return scan.rows.filter(row => (row.effectiveDate !== employee.effectiveDate || row.positionNumber !== employee.positionNumber)
    && (row.emplId !== null && emplIds.includes(row.emplId) || row.email.toLowerCase() === employee.email.toLowerCase() || row.dob === employee.dob));
}
