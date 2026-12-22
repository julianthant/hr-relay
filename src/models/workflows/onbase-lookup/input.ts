import { REFERENCE_CHECK_ID } from "../../processing/workbooks/reference-fields.js";
import { ONBASE_EXAMPLE_INPUT } from "../../systems/onbase/import-document.js";
import { OnbaseLookupInput } from "../../systems/onbase/read-documents.js";
import { defineCanonicalInput } from "../../workflow/canonical-input.js";
import type { InputRunSurface } from "../../workflow/ingress.js";

export { OnbaseLookupInput };
export const onbaseLookupCanonicalInput = defineCanonicalInput(OnbaseLookupInput, OnbaseLookupInput, [
  { emplId: ONBASE_EXAMPLE_INPUT.ucpathId }, { emplId: ONBASE_EXAMPLE_INPUT.ucpathId, pageSha256: "a".repeat(64) },
]);
export const onbaseLookupInputSurface = {
  workbookRows: { typeId: REFERENCE_CHECK_ID, inputField: "emplId" },
  placeholder: "Separate employee IDs with semicolons",
  parser: {
    split: { kind: "delimited", delimiters: [";", "\n"] },
    rules: [{ when: { kind: "pattern", pattern: "eid" }, emit: "emplId" }],
    unmatched: "Enter valid employee IDs.",
  },
  examples: [{ key: "one-eid", label: "Emergency Contact lookup", text: ONBASE_EXAMPLE_INPUT.ucpathId, note: "Check whether the employee has Emergency Contact documents." }],
} satisfies InputRunSurface;
