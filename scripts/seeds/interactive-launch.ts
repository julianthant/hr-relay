import { fileURLToPath } from "node:url";
import { workerExecArgv } from "../../src/backend/app/host/backend-entry.js";
import { HOST_PRIMARY_DISPLAY_ENV } from "../../src/models/config/host-display.js";
import { windowsLocalApplicationData } from "../../src/models/config/secrets.js";

type RefusedBoundary = "command" | "duo" | "home" | "network" | "preflight" | "preload" | "scenario" | "workflow";

export class InteractiveRehearsalRefusedError extends Error {
  constructor(boundary: RefusedBoundary) {
    super(`interactive-rehearsal-${boundary}-refused`);
    this.name = "InteractiveRehearsalRefusedError";
  }
}

export const INTERACTIVE_PRELOAD = new URL("./interactive-preload.ts", import.meta.url).href;
export const REHEARSAL_HOME_SUFFIX = ".home";

export const guardedEntry = (entry: URL): string[] =>
  [...workerExecArgv(["--conditions=development", "--import", INTERACTIVE_PRELOAD]), fileURLToPath(entry)];

export function rehearsalEnvironment(storeDirectory: string, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const home = `${storeDirectory}${REHEARSAL_HOME_SUFFIX}`;
  return { HOME: home, [HOST_PRIMARY_DISPLAY_ENV]: "none",
    ...(platform === "win32" ? { USERPROFILE: home, LOCALAPPDATA: windowsLocalApplicationData() } : {}) };
}
