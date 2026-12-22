import type { AssistantScreen } from '../../../models/dashboard/assistant.js';

type LocalView = 'records' | 'intake' | 'run-dialog' | 'invalid-day' | 'unavailable-run' | 'other';
export type AssistantView = AssistantScreen | LocalView;

export interface AssistantOrigin {
  readonly view: AssistantView;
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
const UNNAMED_VIEW = 'another view';
const VIEW_LABELS: Readonly<Record<AssistantView, string>> = {
  ...SCREEN_LABELS,
  records: 'Records',
  intake: 'Intake',
  'run-dialog': 'the Run dialog',
  'invalid-day': UNNAMED_VIEW,
  'unavailable-run': UNNAMED_VIEW,
  other: UNNAMED_VIEW,
};

function isScreen(view: AssistantView): view is AssistantScreen {
  return Object.hasOwn(SCREEN_LABELS, view);
}

export function sentScreen(view: AssistantView | undefined): AssistantScreen | undefined {
  return view !== undefined && isScreen(view) ? view : undefined;
}

export function subjectRunId(subjectRef: string | undefined): string | undefined {
  if (subjectRef === undefined) return undefined;
  const match = /^run_(.+)_\d+$/u.exec(subjectRef);
  return match?.[1] ?? subjectRef;
}

export function originFor(view: AssistantView = 'other', subjectRef?: string, runLabel?: string): AssistantOrigin {
  const runId = subjectRunId(subjectRef);
  return {
    view,
    ...(runId === undefined ? {} : { runId }),
    ...(runLabel === undefined ? {} : { runLabel }),
  };
}

export function originLabel(origin: AssistantOrigin | undefined, current: AssistantOrigin): string | undefined {
  if (origin === undefined) return undefined;
  const runDiffers = origin.runId !== undefined && origin.runId !== current.runId;
  if (origin.view === current.view && !runDiffers) return undefined;
  const label = `Asked from ${VIEW_LABELS[origin.view]}`;
  return runDiffers ? `${label} · ${origin.runLabel ?? origin.runId}` : label;
}
