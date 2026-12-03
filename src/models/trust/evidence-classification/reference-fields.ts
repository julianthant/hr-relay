import { deepFreeze } from "../../../rules/validation/immutability.js";
import { open, taskOutput } from "./support/row-builders.js";

export const referenceFieldRows: readonly unknown[] = deepFreeze([
  ...open(taskOutput("workbooks/read-reference-fields"), "review", "matches", "missingKey"),
  ...["captured", "mismatches", "missingRows"].map(path => ({
    scope: taskOutput("workbooks/read-reference-fields"), path, classification: "sensitive-hr", transform: "drop",
  })),
]);
