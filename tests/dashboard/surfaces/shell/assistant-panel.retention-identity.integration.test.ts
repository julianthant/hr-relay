// @vitest-environment jsdom
import { afterEach, it, vi } from 'vitest';
import { retainAttachment } from '../../../support/helpers/dashboard/assistant-retention-journey.js';
import { createRunJourneyWorld } from '../../../support/helpers/dashboard/run-journey-world.js';

vi.mock('../../../../src/dashboard/surfaces/spreadsheets/spreadsheet-import-client.js', async () => ({
  importSpreadsheetInWorker: (await import('../../../../src/rules/spreadsheets/workbook-io.js')).importWorkbook,
}));
const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);
it.each([
  'unidentified session replacement', 'unidentified edited draft', 'held unidentified', 'late unidentified', 'unidentified replacement',
  'unidentified aborted history', 'pushed unidentified text', 'pushed unidentified removed', 'pushed unidentified edited',
  'pushed unidentified replacement', 'late unidentified text', 'late unidentified edited text', 'pushed unidentified before proof',
  'late verified text', 'late verified files', 'late verified removed', 'late verified partial', 'late verified added',
  'pushed unidentified partial', 'pushed unidentified added',
] as const)('retains the stored attachment once after %s', mode => retainAttachment(world, mode));
