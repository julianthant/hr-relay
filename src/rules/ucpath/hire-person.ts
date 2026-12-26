import { z } from "zod";
import { HireEmployeeSchema } from "../../models/people/hire-employee.js";
import type { EarlierWriteEvidence } from "../../models/task/competing-write.js";
import { ucpathHireKey, UcpathHireFindingSchema, type UcpathHireFinding, type UcpathHireQuery, type UcpathHireScan } from "../../models/ui/ucpath-hire.js";

const StoredHireSchema = z.object({ hire: z.object({
  emplId: UcpathHireFindingSchema.shape.emplId,
  employee: HireEmployeeSchema.pick({ firstName: true, lastName: true, dob: true, email: true, ssn: true,
    effectiveDate: true, positionNumber: true }).strip(),
}) });
const SavedTransactionSchema = z.object({ transactionId: UcpathHireFindingSchema.shape.transactionId });
const SavedHireSchema = UcpathHireFindingSchema.pick({ displayedName: true, emplId: true, email: true, dob: true }).strip();
type HirePerson = z.infer<typeof StoredHireSchema>["hire"];

export const normalizedHireName = (value: string): string => value.trim().replace(/\s+/gu, " ").toLowerCase();
const personName = ({ employee }: HirePerson) => normalizedHireName(`${employee.firstName} ${employee.lastName}`);

function isSameHirePerson(left: HirePerson, right: HirePerson): boolean {
  return left.emplId !== null && left.emplId === right.emplId
    || left.employee.ssn !== null && left.employee.ssn === right.employee.ssn
    || left.employee.email.toLowerCase() === right.employee.email.toLowerCase()
    || left.employee.dob === right.employee.dob && personName(left) === personName(right);
}

function sharesName({ employee }: HirePerson, earlier: HirePerson): boolean {
  return normalizedHireName(employee.firstName) === normalizedHireName(earlier.employee.firstName)
    || normalizedHireName(employee.lastName) === normalizedHireName(earlier.employee.lastName);
}

function sharesDisplayedName({ employee }: HirePerson, displayedName: string): boolean {
  const first = normalizedHireName(employee.firstName), last = normalizedHireName(employee.lastName);
  const [family = "", given] = displayedName.split(",").map(normalizedHireName);
  return given === undefined ? family.startsWith(`${first} `) || family.endsWith(` ${last}`)
    : family === last || `${given} `.startsWith(`${first} `);
}

function isSavedForPerson(input: UcpathHireQuery, saved: z.infer<typeof SavedHireSchema>): boolean {
  return input.emplId !== null && input.emplId === saved.emplId
    || input.employee.email.toLowerCase() === saved.email.toLowerCase()
    || input.employee.dob === saved.dob && sharesDisplayedName(input, saved.displayedName);
}

function mayBeSameHirePerson(input: UcpathHireQuery, { idempotencyKey, storedInputs, subjectNameMatches, saved }: EarlierWriteEvidence): boolean {
  const [system, email, effectiveDate, positionNumber] = idempotencyKey.split("|");
  const proof = SavedHireSchema.safeParse(saved?.proof);
  if (proof.success && isSavedForPerson(input, proof.data)) return true;
  const stored = storedInputs.flatMap(value => {
    const parsed = StoredHireSchema.safeParse(value);
    return parsed.success ? [parsed.data.hire] : [];
  }).filter(({ employee }) => employee.email.toLowerCase() === email && employee.effectiveDate === effectiveDate
    && employee.positionNumber === positionNumber);
  if (stored.length > 0) return stored.some(earlier => isSameHirePerson(input, earlier)
    || earlier.employee.dob === input.employee.dob && (saved === undefined || sharesName(input, earlier)));
  if (subjectNameMatches || email === input.employee.email.toLowerCase()) return true;
  if (proof.success) return false;
  return system !== ucpathHireKey(input).split("|")[0] || !email || subjectNameMatches === undefined;
}

export function hireBlocksAnother(input: UcpathHireQuery, earlier: EarlierWriteEvidence): boolean {
  const transaction = SavedTransactionSchema.safeParse(earlier.saved?.proof);
  if (transaction.success && input.reviewedTransactionIds?.includes(transaction.data.transactionId) === true) return false;
  return mayBeSameHirePerson(input, earlier);
}

export function otherHireTransactions({ employee }: Pick<UcpathHireQuery, "employee">, emplIds: readonly string[],
  scan: UcpathHireScan): UcpathHireFinding[] {
  return scan.rows.filter(row => (row.effectiveDate !== employee.effectiveDate || row.positionNumber !== employee.positionNumber)
    && (row.emplId !== null && emplIds.includes(row.emplId) || row.email.toLowerCase() === employee.email.toLowerCase() || row.dob === employee.dob));
}
