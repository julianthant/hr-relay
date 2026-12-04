import assert from "node:assert/strict";
import { afterAll, afterEach, it, vi } from "vitest";
import type { AuthorityRepositories } from "../../../src/backend/storage/sqlite/authority-repositories.js";
import { ERROR_CATALOG } from "../../../src/models/failures/error-catalog.js";
import { createOnboardingRunWorld } from "../../support/helpers/backend/onboarding-run-world.js";

const world = createOnboardingRunWorld();
afterAll(world.close);
afterEach(world.cleanup);

it("propagates corruption when the retained worksheet identity contradicts the captured revision", async () => {
  const f = await world.fixture();
  const command = f.choice(f.park(f.start()));
  const transaction = f.database.withAuthorityTransaction.bind(f.database);
  const fault = vi.spyOn(f.database, "withAuthorityTransaction").mockImplementation(
    <Result>(work: (repositories: AuthorityRepositories) => Result) => transaction(repositories => work({
      ...repositories,
      workbooks: {
        ...repositories.workbooks,
        read: libraryId => {
          const retained = repositories.workbooks.read(libraryId);
          if (retained === undefined) return undefined;
          const workbook = structuredClone(retained.workbook);
          const sheet = workbook.sheets.find(candidate => candidate.id === f.selection.sheetId);
          assert.ok(sheet);
          sheet.name = "Contradictory worksheet";
          return { ...retained, workbook };
        },
      },
    })));
  try {
    assert.throws(() => f.kernel.execute(command), { name: "WorkbookLibraryError", code: "WORKBOOK_STORAGE_CORRUPT" });
  } finally {
    fault.mockRestore();
  }
});

it("refuses the row choice when the live workbook version changes", async () => {
  const f = await world.fixture();
  const command = f.choice(f.park(f.start()));
  f.edit(workbook => { workbook.name = "Changed.xlsx"; });

  assert.deepEqual(f.kernel.execute(command), {
    state: "rejected", commandId: command.commandId, code: "invalid-state", message: ERROR_CATALOG.WORKBOOK_VERSION_CONFLICT.text,
  });
});
