import { lstatSync } from "node:fs";
import { join } from "node:path";
import { rebuildRuntimeIsolation } from "../config/runtime-isolation.js";
import { fixedLayoutUnfinished, readFixedLayoutIntent } from "../../storage/maintenance/fixed-layout.js";
import { noteIncompleteStop, STOP_RECORD_FAILURE } from "./stop-limit.js";

export function stopMarker(workspace: string): string {
  return join(workspace, rebuildRuntimeIsolation.stateRoot, "stop-incomplete");
}

export function noteWorkspaceStop(workspace: string, write: (message: string) => void): string | undefined {
  try {
    if (!lstatSync(join(workspace, ".tracker", "control", "installation.json"), { throwIfNoEntry: false })?.isFile()) return;
    if (lstatSync(join(workspace, rebuildRuntimeIsolation.stateRoot, "state.db"), { throwIfNoEntry: false })) return;
    if (fixedLayoutUnfinished(readFixedLayoutIntent(workspace)?.phase ?? "absent")) return;
  } catch {
    write(STOP_RECORD_FAILURE);
    return;
  }
  return noteIncompleteStop(stopMarker(workspace), write);
}
