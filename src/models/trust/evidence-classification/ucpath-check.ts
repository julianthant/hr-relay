import { salaryCostTransferRows } from "./salary-cost-transfer.js";
import { deepFreeze } from "../../../rules/validation/immutability.js";
import { ucpathReadEvidence } from "./support/row-builders.js";

export const check: readonly unknown[] = deepFreeze([...ucpathReadEvidence.check, ...salaryCostTransferRows]);
