import { vi } from "vitest";
import type { AuthorityDatabase } from "../../../../../src/backend/storage/sqlite/authority-database.js";
import * as logoutBinding from "../../../../../src/backend/storage/sqlite/authority-database/pending-logout.js";

type SettleLogout = AuthorityDatabase["logout"]["settlePendingLogout"];

export async function observeSettlement(
  intercept: (settle: SettleLogout, ...input: Parameters<SettleLogout>) => ReturnType<SettleLogout> = (settle, ...input) => settle(...input),
) {
  const actual = await vi.importActual<typeof logoutBinding>("../../../../../src/backend/storage/sqlite/authority-database/pending-logout.js");
  const settlement = vi.fn(intercept);
  const binding = vi.mocked(logoutBinding.bindLogout);
  binding.mockImplementation((...ports) => {
    const logout = actual.bindLogout(...ports);
    return { ...logout, settlePendingLogout: (...input) => settlement(logout.settlePendingLogout, ...input) };
  });
  return { mock: settlement.mock, mockRestore: () => binding.mockReset() };
}
