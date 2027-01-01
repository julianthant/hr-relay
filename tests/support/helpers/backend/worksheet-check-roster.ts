import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createWorkbookLibraryService } from "../../../../src/backend/workbooks/workbook-library-service.js";
import { AssistantM1RespondEnvelopeSchema, type AssistantWorksheetScope } from "../../../../src/models/dashboard/assistant.js";
import type { clientDoor, ServedAssistantFixture } from "./served-assistant.js";
import { unexpectedWorkbookSync } from "./workbook-sync.js";

export const ROSTER_NAME = 'Fixture roster';

export function fixtureRoster({ context, clock }: ServedAssistantFixture, sheets: readonly (readonly (readonly string[])[])[]) {
  const library = createWorkbookLibraryService({ sync: unexpectedWorkbookSync, repository: context.database.authority.workbooks, clock });
  const fields = ['eid', 'fullName'], headers = ['Employee ID', 'Full Name'];
  const type = library.putType({ id: 'fixture-roster', name: ROSTER_NAME, keyFieldId: 'eid', fields, defaultWorkbookId: null });
  const row = (values: readonly string[]) => ({ id: randomUUID(), cells: values.map(value => ({ value })) });
  const workbook = library.create({ name: ROSTER_NAME, themes: [], hasFormulas: false, sheets: sheets.map((data, index) => ({ id: randomUUID(), name: `Roster ${String(index + 1)}`, width: 2,
    hidden: [], columnBindings: fields.map((fieldId, column) => ({ id: randomUUID(), sourceColumn: column, sourceHeader: headers[column], fieldId, basis: 'header' })),
    rows: [row(headers), ...data.map(values => row(values))],
  })) });
  const entry = library.catalog().find(candidate => candidate.libraryId === workbook.libraryId);
  assert.ok(entry);
  library.localLibraryAction(entry.libraryId, { operationId: randomUUID(), expectedRevision: entry.state.revision, expectedVersion: entry.version,
    change: { kind: 'metadata', metadata: { typeId: type.id, sharePoint: null } } }, clock.now().toISOString());
  const expected = library.read(entry.libraryId), journal = library.journal(entry.libraryId);
  return { library, libraryId: entry.libraryId, unchanged() {
    assert.deepEqual(library.read(entry.libraryId), expected);
    assert.deepEqual(library.journal(entry.libraryId), journal);
  } };
}

export function captured({ library, libraryId }: ReturnType<typeof fixtureRoster>, rows: readonly number[]): AssistantWorksheetScope {
  const { version, workbook: { sheets: [sheet] } } = library.read(libraryId);
  return { kind: 'selected', libraryId, sheetId: sheet.id, version, rowIds: rows.map(index => sheet.rows[index].id) };
}

export async function openChat(door: ReturnType<typeof clientDoor>, conversationId: string = randomUUID()) {
  let expectedRevision = 1;
  await door.history({ operation: 'create', conversationId, title: 'Chat' });
  return async (input: Readonly<{ message: string; worksheet?: AssistantWorksheetScope; attachmentsLeftOut?: true }>) => {
    const envelope = AssistantM1RespondEnvelopeSchema.parse(await door.respond({ conversationId, expectedRevision, messageId: randomUUID(), ...input }));
    assert.ok(envelope.kind === 'result' && envelope.receipt !== undefined && envelope.result.state === 'answered');
    expectedRevision = envelope.receipt.revision;
    return envelope.result.reply.parts;
  };
}
