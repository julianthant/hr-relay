import { expect, it } from "vitest";
import { parseTransactionEmployeeRouting } from "../../../../../src/backend/systems/ucpath/driver/transaction-employee-operation.js";
it.each(["NEW", "PENDING", ""])("keeps unassigned employee ID %s pending", value => {
  expect(parseTransactionEmployeeRouting(`Transaction: T009000001, ID: ${value}, Effdt: 2026-09-28, Unit: SDCMP`, "T009000001").emplId).toBeNull();
});
it("binds the exact transaction and refuses unknown employee IDs", () => {
  expect(parseTransactionEmployeeRouting("Transaction: T009000001, ID: 10000001, Effdt: 2026-09-28, Unit: SDCMP", "T009000001").emplId).toBe("10000001");
  expect(() => parseTransactionEmployeeRouting("Transaction: T009000002, ID: 10000001, Effdt: 2026-09-28, Unit: SDCMP", "T009000001")).toThrow(/match/u);
  expect(() => parseTransactionEmployeeRouting("Transaction: T009000001, ID: ERROR, Effdt: 2026-09-28, Unit: SDCMP", "T009000001")).toThrow(/unrecognized/u);
});
