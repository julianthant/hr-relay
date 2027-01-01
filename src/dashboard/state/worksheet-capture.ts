import type { AssistantWorksheetScope } from '../../models/dashboard/assistant.js';

export type WorksheetCapture = Readonly<{ key: string; label: string; scope?: AssistantWorksheetScope; refusal?: string }>;

function createWorksheetCapture() {
  let displayed: WorksheetCapture | undefined, dismissed: string | undefined;
  const listeners = new Set<() => void>();
  const notify = () => { for (const listener of listeners) listener(); };
  const publish = (next: WorksheetCapture | undefined) => {
    if (next !== undefined && next.key !== dismissed) dismissed = undefined;
    displayed = next;
    notify();
  };
  return Object.freeze({
    publish,
    hold: (capture: WorksheetCapture | undefined) => () => {
      publish(capture);
      return () => { publish(undefined); };
    },
    read: () => displayed === undefined || displayed.key === dismissed ? undefined : displayed,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    dismiss() {
      dismissed = displayed?.key;
      notify();
    },
  });
}

export const worksheetCapture = createWorksheetCapture();
