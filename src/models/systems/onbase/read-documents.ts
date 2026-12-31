import { z } from "zod";
import { CANONICAL_FIELDS } from "../../fields/registry.js";
import { FingerprintSchema, taskId } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { ONBASE_IMPORT_ERROR_CODES } from "./import-document.js";

export const OnbaseLookupInput = z.strictObject({
  emplId: CANONICAL_FIELDS.eid.schema,
  pageSha256: FingerprintSchema.optional(),
});
export const OnbaseLookupReason = z.enum([
  "retrieval-completeness-unproved", "retrieval-incomplete", "retrieval-columns-unproved",
  "retrieval-document-id-duplicated", "retrieval-changed", "retrieval-subject-mismatch",
  "retrieval-keywords-not-cleared", "retrieval-filter-mismatch", "selection-read-back-mismatch",
  "saved-pdf-link-missing", "saved-pdf-link-foreign", "saved-pdf-unreadable",
  "application-unproved", "retrieval-unavailable",
]);
const ComparisonMode = z.enum(["document-presence", "exact-page"]);
export const OnbaseLookupResult = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("present"), comparisonMode: z.literal("document-presence"), matches: z.number().int().positive() }),
  z.strictObject({ state: z.literal("exact-page-present"), comparisonMode: z.literal("exact-page"), matches: z.literal(1) }),
  z.strictObject({ state: z.literal("absent"), comparisonMode: z.literal("document-presence") }),
  z.strictObject({ state: z.literal("exact-page-absent"), comparisonMode: z.literal("exact-page") }),
  z.strictObject({ state: z.literal("ambiguous"), comparisonMode: z.literal("exact-page"), matches: z.number().int().min(2) }),
  z.strictObject({ state: z.literal("unknown"), comparisonMode: ComparisonMode, reason: OnbaseLookupReason }),
]);
export type OnbaseLookupInputValue = z.output<typeof OnbaseLookupInput>;
export type OnbaseLookupResultValue = z.output<typeof OnbaseLookupResult>;

export const OnbaseLookupDocuments = defineTaskContract({
  id: taskId("onbase/read-documents"), title: "Look up Emergency Contact documents", effect: "read",
  input: OnbaseLookupInput, output: OnbaseLookupResult,
  errorCodes: ONBASE_IMPORT_ERROR_CODES,
  subject: { kind: "none", reason: "Presence search matches employee and document type. Exact-page proof also matches Document Name." },
  freshness: { defaultMaxAgeMs: 0, defaultOverride: "forbidden" }, provenance: { default: "live" },
  scenarios: ["onbase-lookup/presence"], example: { state: "present", comparisonMode: "document-presence", matches: 1 },
});
