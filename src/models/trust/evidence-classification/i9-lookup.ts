import { deepFreeze } from "../../../rules/validation/immutability.js";
import { open, person, taskOutput, workflowInput, workflowResult } from "./support/row-builders.js";

export const i9LookupRows: readonly unknown[] = deepFreeze([
  ...["i9-lookup", "i9-lookup-lookup"].flatMap(id => [
    ...person(workflowInput(id), "verifiedEid"),
    ...person(workflowInput(id), "lastName", "firstName"),
    { scope: workflowInput(id), path: "ssn", classification: "direct-identifier", transform: "drop" },
  ]),
  ...[taskOutput("i9/read-section2-signer"), taskOutput("workflow:i9-lookup/read-result"), workflowResult("i9-lookup"), workflowResult("i9-lookup-lookup")].flatMap(scope => [
    ...person(scope, "signerName", "profileId", "i9Id"),
    ...open(scope, "i9Status"),
  ]),
]);
