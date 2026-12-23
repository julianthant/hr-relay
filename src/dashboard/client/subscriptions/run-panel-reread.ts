import type { RunPanel } from "../../../models/dashboard/subscription.js";

interface OpenPanel {
  readonly panels: Map<string, RunPanel>;
  openRun: string | undefined;
  panelBase: RunPanel | undefined;
}

export interface PanelReread {
  reread(): boolean;
}

export interface PanelRereadWriter extends PanelReread {
  rereadWith(source: () => boolean): void;
}

export function panelReread(state: OpenPanel, changed: () => void): PanelRereadWriter {
  let source = (): boolean => false;
  return {
    rereadWith: next => { source = next; },
    reread: () => {
      if (state.openRun === undefined || !source()) return false;
      state.panelBase = undefined;
      if (state.panels.delete(state.openRun)) changed();
      return true;
    },
  };
}
