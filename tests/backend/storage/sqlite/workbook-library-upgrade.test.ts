import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { it } from "vitest";
import { bindRunWorkbookReference } from "../../../../src/models/dashboard/workbooks.js";
import { assertNoActiveHistoricalWorkbookReferences } from "../../../../src/backend/storage/sqlite/workbook-library-upgrade.js";
import { historicalWorkbookReference } from "../../../support/fixtures/storage/workbook-no-versions.js";

it("lists each blocking run once in ID order and omits terminal and unrelated active runs", () => {
  using database = new DatabaseSync(":memory:");
  database.exec("CREATE TABLE runs (id TEXT PRIMARY KEY, state TEXT, lifecycle_json TEXT)");
  const insert = database.prepare("INSERT INTO runs VALUES(?,?,?)");
  const id = (last: number) => `00000000-0000-4000-8000-00000000000${last}`;
  const { request, snapshot } = historicalWorkbookReference.value;
  const { versionId: _versionId, versionName: _versionName, ...content } = snapshot;
  const current = bindRunWorkbookReference({
    typeId: request.typeId, libraryId: snapshot.libraryId, sheetId: snapshot.worksheets[0].sheetId,
    expectedVersion: snapshot.version, keys: request.keys, fields: request.fields,
  }, content);
  const rows = [
    [id(5), "parked-gate", []],
    [id(4), "parked-gate", [current]],
    [id(3), "terminal", [historicalWorkbookReference]],
    [id(2), "parked-gate", [historicalWorkbookReference]],
    [id(1), "queued", [current, historicalWorkbookReference, historicalWorkbookReference]],
  ] as const;
  for (const [runId, state, workbookReferences] of rows) {
    insert.run(runId, state, JSON.stringify({ input: { workbookReferences } }));
  }
  assert.throws(() => assertNoActiveHistoricalWorkbookReferences(database), {
    message: `workbook-no-versions-active-historical-reference: ${id(1)} (queued), ${id(2)} (parked-gate). Settle these runs in the dashboard before upgrading.`,
  });
});
