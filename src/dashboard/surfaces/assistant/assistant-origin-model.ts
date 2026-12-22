import type { AssistantScreen } from '../../../models/dashboard/assistant.js';

export interface AssistantOrigin {
  readonly screen?: AssistantScreen;
  readonly runId?: string;
  readonly runLabel?: string;
}

const SCREEN_LABELS: Readonly<Record<AssistantScreen, string>> = {
  'run-checks': 'Run checks',
  'run-logs': 'Logs',
  queue: 'Queue',
  spreadsheets: 'Spreadsheets',
  explorer: 'Explorer',
  analytics: 'Analytics',
};

export function subjectRunId(subjectRef: string | undefined): string | undefined {
  if (subjectRef === undefined) return undefined;
  const match = /^run_(.+)_\d+$/u.exec(subjectRef);
  return match?.[1] ?? subjectRef;
}

export function originFor(
  screen: AssistantScreen | undefined,
  subjectRef: string | undefined,
  runLabel?: string,
): AssistantOrigin | undefined {
  const runId = subjectRunId(subjectRef);
  if (screen === undefined && runId === undefined) return undefined;
  return {
    ...(screen === undefined ? {} : { screen }),
    ...(runId === undefined ? {} : { runId }),
    ...(runLabel === undefined ? {} : { runLabel }),
  };
}

export function originLabel(origin: AssistantOrigin | undefined, current: AssistantOrigin | undefined): string | undefined {
  if (origin === undefined) return undefined;
  const screenDiffers = origin.screen !== undefined && origin.screen !== current?.screen;
  const runDiffers = origin.runId !== undefined && origin.runId !== current?.runId;
  if (!screenDiffers && !runDiffers) return undefined;
  const screenText = origin.screen === undefined ? undefined : SCREEN_LABELS[origin.screen];
  const runText = runDiffers ? (origin.runLabel ?? origin.runId) : undefined;
  if (screenText !== undefined && runText !== undefined) return `Asked from ${screenText} · ${runText}`;
  if (screenText !== undefined) return `Asked from ${screenText}`;
  if (runText !== undefined) return `Asked about ${runText}`;
  return undefined;
}
