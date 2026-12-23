import type { z } from "zod";
import type { OnboardingReadOtherHires } from "../../models/workflows/onboarding/read-other-hires.js";
import { otherHireTransactions } from "../ucpath/hire-person.js";

export function readOtherHires({ employee, match, subject, findings }: z.output<typeof OnboardingReadOtherHires.input>): z.output<typeof OnboardingReadOtherHires.output> {
  const emplIds = [...match.hits, ...match.confirmed].map(({ emplId }) => emplId);
  const transactions = otherHireTransactions({ employee }, emplIds, findings)
    .map(({ transactionId, approvalStatus, effectiveDate, positionNumber }) => ({ transactionId, approvalStatus, effectiveDate, positionNumber }));
  const settled = subject.state === "existing-person" && subject.matchedBy !== undefined;
  return { review: settled && transactions.length === 0 ? "not-required" : "required", transactions };
}
