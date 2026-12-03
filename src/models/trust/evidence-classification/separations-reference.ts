import { deepFreeze } from "../../../rules/validation/immutability.js";
import { person, workflowInput, workflowResult } from "./support/row-builders.js";

export const separationsReferenceRows: readonly unknown[] = deepFreeze([
  ...person(workflowInput("separations-reference-check"), "emplId", "employeeName"),
  ...person(workflowResult("separations-reference-check"), "emplId"),
]);
