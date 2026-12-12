import { installCurrentWorkbookTables } from "../../support/fixtures/storage/workbook-library-layout.js";
import { unexpectedWorkbookSync } from "../../support/helpers/backend/workbook-sync.js";
import { DatabaseSync } from 'node:sqlite';
import { rmSync } from 'node:fs';
import { afterEach } from 'vitest';
import { configureWritableConnection } from '../../../src/backend/storage/sqlite/authority-connection.js';
import { createWorkbookLibraryRepository } from '../../../src/backend/storage/sqlite/workbook-library-repository.js';
import { createWorkbookLibraryService } from '../../../src/backend/workbooks/workbook-library-service.js';
import { manualClock } from '../../../src/rules/time/clock.js';
import { IsoInstantSchema } from '../../../src/rules/identity/ids.js';

export const at = IsoInstantSchema.parse('2026-11-02T00:00:00.000Z');
export function masterWorkbookFixture() {
  const roots: string[] = [];
  const databases: DatabaseSync[] = [];
  afterEach(() => { databases.splice(0).forEach(db => db.close()); roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })); });
  function open(path = ':memory:', initialize = true) {
    const database = new DatabaseSync(path); databases.push(database); configureWritableConnection(database, 5000);
    if (initialize) installCurrentWorkbookTables(database);
    const tx = <T>(work: () => T): T => {
      database.exec('BEGIN IMMEDIATE');
      try { const value = work(); database.exec('COMMIT'); return value; } catch (error) { database.exec('ROLLBACK'); throw error; }
    };
    const repository = createWorkbookLibraryRepository({ database, read: tx, mutate: work => tx(() => work().result) });
    const service = createWorkbookLibraryService({ sync: unexpectedWorkbookSync, repository, clock: manualClock(new Date(at)) });
    return { database, repository, service };
  }
  return { open, roots };
}
