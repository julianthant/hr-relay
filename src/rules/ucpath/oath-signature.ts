import { DateOnlySchema } from "../identity/ids.js";
import { matchesExactPersonName } from "../matching/name-match.js";
import { OathRefusalError } from "../../models/workflows/oath-signature/refusal.js";
import type { OathProfile, OathSubject, OathTarget } from "../../models/systems/ucpath/oath-signature.js";
import type { CrmOathWitness } from "../../models/systems/crm/read-oath-witness.js";

export function assertOathSubject(profile: OathProfile, subject: OathSubject): void {
  if (profile.emplId !== subject.emplId || !matchesExactPersonName(profile.displayedName, subject.expectedName)) {
    throw new OathRefusalError("OATH_IDENTITY_MISMATCH");
  }
  if (profile.explicitEmpty !== (profile.dates.length === 0)) throw new OathRefusalError("OATH_PROFILE_UNREADABLE");
}

export function oathProfileState(profile: OathProfile, target: OathTarget): "present" | "absent" {
  assertOathSubject(profile, target);
  if (profile.dates.length === 0 && profile.explicitEmpty) return "absent";
  if (profile.dates.length === 1 && profile.dates[0] === target.signatureDate) return "present";
  throw new OathRefusalError("OATH_DATE_CONFLICT");
}

export function oathTargetFromWitness(input: { emplId: OathTarget["emplId"]; expectedName?: string; signatureDate?: OathTarget["signatureDate"] }, witness: CrmOathWitness): OathTarget {
  if (witness.state !== "signed" || witness.emplId !== input.emplId) throw new OathRefusalError("OATH_EMPLOYMENT_UNPROVED");
  if (input.expectedName !== undefined && !matchesExactPersonName(witness.displayedName, input.expectedName)) throw new OathRefusalError("OATH_IDENTITY_MISMATCH");
  const signatureDate = DateOnlySchema.parse(input.signatureDate ?? witness.signatureDate);
  return { emplId: witness.emplId, expectedName: witness.displayedName, signatureDate };
}

export function witnessTransition(rows: readonly (readonly string[])[]) {
  const events = rows.filter(row => row.length === 5 && row[4]?.trim() === "Witness Ceremony Oath New Hire Signed");
  if (events.length === 0) return null;
  if (events.length !== 1) throw new OathRefusalError("OATH_HISTORY_UNREADABLE");
  const match = events[0]?.[0]?.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}:\d{2}\s+[AP]M)$/u);
  if (match === null || match === undefined) throw new OathRefusalError("OATH_HISTORY_UNREADABLE");
  const date = DateOnlySchema.safeParse(`${match[3]}-${match[1]?.padStart(2, "0")}-${match[2]?.padStart(2, "0")}`);
  const time = match[4];
  if (!date.success || time === undefined || !/^(?:[1-9]|1[0-2]):[0-5]\d\s+[AP]M$/u.test(time)) throw new OathRefusalError("OATH_HISTORY_UNREADABLE");
  return { signatureDate: date.data, signatureTime: time };
}
