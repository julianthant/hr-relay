import type { SettingsExitGuard } from "./navigation/navigation-model.js";
import type { RunNavigation } from "./navigation/run-navigation.js";

interface RunOpening {
  readonly resolve: () => Promise<RunNavigation>;
  readonly current: () => boolean;
  readonly open: (result: RunNavigation) => boolean;
  readonly leaveSettings: SettingsExitGuard;
  readonly settingsOpen: boolean;
}

export function openResolvedRun({ resolve, current, open, leaveSettings, settingsOpen }: RunOpening): void {
  const prepare = async (stillPending: () => boolean) => {
    const result = await resolve();
    if (!stillPending() || !current()) return undefined;
    if (result.state === "refused") {
      open(result);
      return undefined;
    }
    return () => open(result);
  };
  void resolve().then(result => {
    if (!current()) return;
    if (result.state === "refused") {
      open(result);
      return;
    }
    leaveSettings(() => { if (current()) open(result); }, undefined, current, settingsOpen ? prepare : undefined);
  });
}
