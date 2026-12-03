import { deepFreeze } from "../../../rules/validation/immutability.js";
import { OCR_FORM_PAGE, open, person, taskOutput } from "./support/row-builders.js";

export const separationsFixtureRows: readonly unknown[] = deepFreeze([
  // Private Plan 1 form fixtures wrap their output in a namespace absent from active contracts.
  ...[
    taskOutput("kuali/read-separation-document"),
    OCR_FORM_PAGE,
    taskOutput("ucpath/search-person-org"),
    taskOutput("kuali/match-separation-finalization"),
    taskOutput("kuali/verify-separation-finalization"),
  ].flatMap((scope) => [
    ...person(scope, "fictional.employee"),
    ...open(scope, "fictional.documentNumber", "fictional.lastDayWorked", "fictional.separationDate", "fictional.holidayPay", "fictional.department", "fictional.title", "fictional.reason", "fictional.effectiveDate", "fictional.template", "fictional.pending", "fictional.transaction", "fictional.finalPay", "fictional.mode", "fictional.review"),
    { scope, path: "fictional.comments", classification: "direct-identifier", transform: "drop" },
    { scope, path: "fictional.managerComments", classification: "direct-identifier", transform: "drop" },
  ]),
]);
