import { DESKTOP_VIEWPORTS } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import { test } from "../support/helpers/dashboard/smoke/scripted-run-fixtures.js";
import { dismissStaleSignerRetry, retryHireSigner, signerFallback } from "./employment-traces.js";

for (const viewport of DESKTOP_VIEWPORTS) {
  test.describe(`Onboarding signer recovery at ${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport });
    test("an inconclusive audit keeps its reason through a keyboard Retry", retryHireSigner("I9_AUDIT_INCONCLUSIVE",
      "The I-9 audit did not establish whether Section 2 was signed. No profile was created."));
    test("an incomplete record keeps its reason through a keyboard Retry", retryHireSigner("I9_SEARCH_INCOMPLETE_RECORD",
      "I-9 search found only records awaiting completion of Section 1 or Section 2. No profile was created."));
    test("an ambiguous employee search keeps its reason through a keyboard Retry", retryHireSigner("I9_LOOKUP_AMBIGUOUS",
      "I-9 search did not find exactly one employee with this name. No profile was created."));
    test("a failed record read keeps its reason through a keyboard Retry", retryHireSigner("I9_LOOKUP_FAILED",
      "The I-9 record could not be read. Review the page before retrying. No profile was created."));
    test("Escape restores safe focus when the Retry opener loses authority", dismissStaleSignerRetry);
    test("an unverified signer observation uses the safe fallback card", signerFallback("unverified"));
    test("an older signer failure without a display uses the safe fallback card", signerFallback("older"));
  });
}
