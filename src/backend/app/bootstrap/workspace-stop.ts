import { lstatSync } from "node:fs";
import { join } from "node:path";
import { rebuildRuntimeIsolation } from "../config/runtime-isolation.js";
import { fixedLayoutUnfinished, readFixedLayoutIntent } from "../../storage/maintenance/fixed-layout.js";
import { hasUnprovedSourceClosure } from "../../storage/source-closure.js";
import { openShutdownMarkers } from "../../storage/maintenance/shutdown-markers.js";
import { INCOMPLETE_STOP_NOTICE, STOP_CHECK_FAILURE, STOP_NOTICE_FAILURE, STOP_RECORD_FAILURE } from "./stop-limit.js";

export function noteWorkspaceStop(workspace: string, write: (message: string) => void): (() => void) | undefined {
  try {
    if (!lstatSync(join(workspace, ".tracker", "control", "installation.json"), { throwIfNoEntry: false })?.isFile()) return;
    if (lstatSync(join(workspace, rebuildRuntimeIsolation.stateRoot, "state.db"), { throwIfNoEntry: false })) return;
    if (fixedLayoutUnfinished(readFixedLayoutIntent(workspace)?.phase ?? "absent")) return;
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) throw error;
    write(STOP_RECORD_FAILURE);
    return;
  }
  try {
    const markers = openShutdownMarkers(workspace);
    if (!markers.noteStop()) return;
    return () => {
      try { markers.consumeStop(); }
      catch (error) {
        if (hasUnprovedSourceClosure(error)) throw error;
        write(STOP_NOTICE_FAILURE);
      }
    };
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) throw error;
    write(STOP_RECORD_FAILURE);
    return;
  }
}

export function reportWorkspaceStop(workspace: string, write: (message: string) => void): void {
  try {
    if (lstatSync(join(workspace, ".tracker", "control", "installation.json"), { throwIfNoEntry: false }) === undefined) return;
    if (lstatSync(join(workspace, ".tracker", "control", "stop-incomplete"), { throwIfNoEntry: false }) === undefined) return;
    if (openShutdownMarkers(workspace).consumeStop()) write(INCOMPLETE_STOP_NOTICE);
  } catch (error) {
    write(STOP_CHECK_FAILURE);
    throw error;
  }
}
