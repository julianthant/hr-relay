import { CatalogedError } from "../../failures/cataloged-error.js";

export const OATH_REFUSAL_CODES = ["OATH_IDENTITY_MISMATCH", "OATH_DATE_CONFLICT", "OATH_PROFILE_UNREADABLE", "OATH_HISTORY_UNREADABLE", "OATH_EMPLOYMENT_UNPROVED"] as const;
type OathRefusalCode = typeof OATH_REFUSAL_CODES[number];
export class OathRefusalError extends CatalogedError<OathRefusalCode> {
  constructor(code: OathRefusalCode) {
    super(code, { disposition: "refused", retryable: false, wireText: "catalog" });
    this.name = "OathRefusalError";
  }
}
