import type { ChildProcess } from "node:child_process";
import type { RuntimeProfile } from "../../src/models/config/define-runtime-isolation.js";
import { noteIncompleteStop, STOP_RECORD_FAILURE } from "../../src/backend/app/bootstrap/stop-limit.js";
import { forceDevelopmentChild } from "./windows-launch.js";

interface StopTarget {
  readonly workspace?: string;
  readonly profile?: RuntimeProfile;
  readonly marker?: string;
}

function live(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

export async function forceLauncherStop(
  children: readonly ChildProcess[], backend: ChildProcess | undefined, target: StopTarget, write: (message: string) => void,
): Promise<void> {
  try {
    if (target.marker !== undefined) noteIncompleteStop(target.marker, write);
    if (!backend || !live(backend)) return;
    const { noteWorkspaceStop } = await import("../../src/backend/app/bootstrap/workspace-stop.js");
    const workspace = target.workspace ?? (await import("../../src/backend/app/config/runtime-isolation.js")).applicationDataWorkspace(undefined, target.profile);
    if (live(backend)) noteWorkspaceStop(workspace, write);
  } catch {
    write(STOP_RECORD_FAILURE);
  } finally {
    for (const child of children) forceDevelopmentChild(child);
  }
}
