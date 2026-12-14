import type { RunNavigation } from "./navigation/run-navigation.js";

interface RunOpening {
  readonly resolve: () => Promise<RunNavigation>;
  readonly current: () => boolean;
  readonly open: (result: RunNavigation) => void;
  readonly leaveSettings: (proceed: () => void) => void;
  readonly settingsOpen: boolean;
}

export function openResolvedRun({ resolve, current, open, leaveSettings, settingsOpen }: RunOpening): void {
  const openCurrent = (result: RunNavigation): void => { if (current()) open(result); };
  void resolve().then(result => {
    if (!current()) return;
    if (result.state === "refused") { open(result); return; }
    leaveSettings(() => {
      if (!current()) return;
      if (settingsOpen) void resolve().then(openCurrent);
      else open(result);
    });
  });
}
