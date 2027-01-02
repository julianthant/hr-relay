import type { RuntimeLifetimeLock } from "../../storage/admission/lifetime-lock.js";
import { processShutdownSignals, registerDashboardStopSignal } from "../composition/runtime-composition.js";
import { applicationDataWorkspace } from "../config/runtime-isolation.js";
import { BACKEND_STOP_MS, clearStopMarker, STOP_TIMEOUT_EXIT } from "./stop-limit.js";
import { noteWorkspaceStop } from "./workspace-stop.js";

export function writeStopNotice(message: string): void {
  process.stderr.write(`${message}\n`);
}

export function dashboardStop(lock: RuntimeLifetimeLock, controller: AbortController, exit: (status: number) => never) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let marker: string | undefined;
  const begin = () => {
    if (timer !== undefined) return;
    timer = setTimeout(() => {
      try { lock.terminateOwnedChildren(); }
      finally { exit(STOP_TIMEOUT_EXIT); }
    }, BACKEND_STOP_MS);
    marker = noteWorkspaceStop(applicationDataWorkspace(), writeStopNotice);
  };
  const dispose = processShutdownSignals(undefined).subscribe(() => {
    begin();
    controller.abort(new Error("dashboard-stop-requested"));
  });
  const unregister = registerDashboardStopSignal(controller.signal, begin);
  return () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
      if (marker !== undefined) clearStopMarker(marker, writeStopNotice);
    }
    unregister();
    dispose();
  };
}
