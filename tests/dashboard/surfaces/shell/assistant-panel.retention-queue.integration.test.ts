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
  'remount', 'refresh', 'switch', 'aborted history', 'late readback', 'held quota', 'late quota', 'actor replacement', 'held usage', 'late usage',
  'pushed usage', 'held disabled', 'late disabled', 'email replacement', 'port replacement', 'wrapped replacement', 'key replacement',
  'crossed usage', 'text usage Send', 'initial owner missing', 'late initial owner missing', 'refreshed initial owner missing', 'mode replacement',
  'disabled during staging', 'pushed email replacement',
] as const)('retains the stored attachment once after %s', mode => retainAttachment(world, mode));
