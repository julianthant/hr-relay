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
  'explicit Retry', 'refresh before Retry', 'direct refresh', 'direct quota', 'direct lost response', 'quota before Retry', 'direct unidentified',
  'file usage before Retry', 'text usage before Retry', 'disabled before Retry', 'direct cancel before storage',
  'direct repeated refresh lost response', 'direct failed list lost response', 'direct switch', 'direct cancel', 'direct cancel lost response',
  'direct pushed lost response', 'direct answer text', 'direct pushed answer text', 'direct lost answer text', 'direct switch answer text',
  'direct mode replacement', 'direct pushed', 'direct pushed unidentified', 'direct refusal', 'direct uncertain',
] as const)('retains the stored attachment once after %s', mode => retainAttachment(world, mode));
