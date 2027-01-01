import { useCallback, useLayoutEffect, useRef } from "react";
import type { NativeRouteHistory, PopstateRouteHandler, RouteHistoryTarget } from "./route-history-model.js";
import type { AppRouteState } from "./url-state.js";

export type PrepareSettingsExit = (stillPending: () => boolean) => Promise<(() => boolean) | undefined>;
export type SettingsExitGuard = (proceed: () => void, cancel?: () => void, current?: () => boolean, prepare?: PrepareSettingsExit) => void;

export function useDashboardNavigation({ route, onPopstateRef, nativeHistory, showingDuoSetup = false, workflow }: {
  route: AppRouteState;
  onPopstateRef: { current: PopstateRouteHandler | undefined };
  nativeHistory: NativeRouteHistory;
  showingDuoSetup?: boolean;
  workflow?: string | undefined;
}) {
  const settingsExitGuard = useRef<SettingsExitGuard | undefined>(undefined);
  const duoSetupOpen = useRef(showingDuoSetup);
  const popstateRevision = useRef(0);
  const onSettingsExitGuardChange = useCallback((guard: SettingsExitGuard | undefined): void => {
    settingsExitGuard.current = guard;
  }, []);
  const leaveSettings = useCallback<SettingsExitGuard>((proceed, cancel, current, prepare) => {
    if (route.settings === undefined) {
      proceed();
      return;
    }
    if (duoSetupOpen.current) {
      cancel?.();
      return;
    }
    const guard = settingsExitGuard.current;
    if (guard === undefined) throw new Error("Settings exit was requested before its draft guard mounted");
    guard(proceed, cancel, current, prepare);
  }, [route.settings]);

  useLayoutEffect(() => {
    duoSetupOpen.current = showingDuoSetup;
    const handlePopstate = (target: RouteHistoryTarget): void => {
      popstateRevision.current++;
      if (showingDuoSetup && route.settingsFrom === "run") {
        nativeHistory.restore(target, () => undefined);
        return;
      }
      if (route.settings === undefined || target.route.settings !== undefined) {
        nativeHistory.accept(target);
        return;
      }
      nativeHistory.restore(target, () => leaveSettings(() => nativeHistory.replay(target)));
    };
    onPopstateRef.current = handlePopstate;
    nativeHistory.showWorkflow(workflow);
    return () => {
      nativeHistory.showWorkflow(undefined);
      if (onPopstateRef.current === handlePopstate) onPopstateRef.current = undefined;
    };
  }, [leaveSettings, nativeHistory, onPopstateRef, route.settings, route.settingsFrom, showingDuoSetup, workflow]);

  return { leaveSettings, onSettingsExitGuardChange, popstateRevision };
}
