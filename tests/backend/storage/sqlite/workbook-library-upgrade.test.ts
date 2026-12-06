import assert from "node:assert/strict";
import { it } from "vitest";
import { bindRunWorkbookReference } from "../../../../src/models/dashboard/workbooks.js";
import { assertNoActiveHistoricalWorkbookReferences } from "../../../../src/backend/storage/sqlite/workbook-library-upgrade.js";
import { historicalWorkbookReference } from "../../../support/fixtures/storage/workbook-no-versions.js";

it("lists each active run with a historical workbook reference once in ID order", () => {
  const id = (last: number) => `00000000-0000-4000-8000-00000000000${last}`;
  const { request, snapshot } = historicalWorkbookReference.value;
  const { versionId: _versionId, versionName: _versionName, ...content } = snapshot;
  const current = bindRunWorkbookReference({
    typeId: request.typeId, libraryId: snapshot.libraryId, sheetId: snapshot.worksheets[0].sheetId,
    expectedVersion: snapshot.version, keys: request.keys, fields: request.fields,
  }, content);
  const activeReferences = [
    { id: id(4), state: "parked-gate", bound: JSON.stringify(current) },
    { id: id(2), state: "parked-gate", bound: JSON.stringify(historicalWorkbookReference) },
    ...[current, historicalWorkbookReference, historicalWorkbookReference].map(reference => ({
      id: id(1), state: "queued", bound: JSON.stringify(reference),
    })),
  ];
  assert.throws(() => assertNoActiveHistoricalWorkbookReferences(activeReferences), {
    message: `workbook-no-versions-active-historical-reference: ${id(1)} (queued), ${id(2)} (parked-gate). Settle these runs in the dashboard before upgrading.`,
  });
});
