import { z } from "zod";
import { PERSON_LOOKUP_EXAMPLE_EID } from "../person-lookup/input.js";
import { UcpathExactTransactionInput, UcpathExactTransactionResult } from "../../systems/ucpath/read-exact-transaction.js";
import { UcpathCheckInput as UcpathCheckJobRowInput, UcpathCheckResultSchema } from "./read-job-row.js";

export const UcpathCheckTransactionInput = UcpathExactTransactionInput.extend({ checkKind: z.literal("transaction") });
export const UcpathCheckInput = z.discriminatedUnion("checkKind", [UcpathCheckJobRowInput, UcpathCheckTransactionInput]);
export const UcpathCheckResult = z.discriminatedUnion("state", [
  ...UcpathCheckResultSchema.options,
  ...UcpathExactTransactionResult.options,
]);

export const ucpathCheckJobRowExample = { emplId: PERSON_LOOKUP_EXAMPLE_EID, checkKind: "job-row" } as const;
export const ucpathCheckTransactionExample = {
  emplId: PERSON_LOOKUP_EXAMPLE_EID, checkKind: "transaction", transactionNumber: "T1234567",
} as const;
