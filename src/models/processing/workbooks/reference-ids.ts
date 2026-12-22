export const REFERENCE_CHECK_ID = "reference-check";
export const REFERENCE_LOOKUP_NODE = "reference-person-lookup";
export const REFERENCE_FIELDS_PREFIX = "reference-fields-";
export const EMPLOYEE_REFERENCE_CHECK = Object.freeze({ id: REFERENCE_CHECK_ID, keyFieldId: "eid" });
const REVIEW_PREFIX = "reference-field-review";
export function referenceReviewId(suffix: string): string { return `${REVIEW_PREFIX}-${suffix}`; }
export function referenceComparisonForGate(gateId: string): string | undefined {
  return gateId.startsWith(`${REVIEW_PREFIX}-`) ? `${REFERENCE_FIELDS_PREFIX}${gateId.slice(REVIEW_PREFIX.length + 1)}` : undefined;
}
