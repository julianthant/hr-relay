import { fileURLToPath } from "node:url";
import { validateSeededLaunch } from "../../src/backend/app/config/launch-workspace.js";
import { workerExecArgv } from "../../src/backend/app/host/backend-entry.js";
import { defineSeededLaunch, SeededLaunchRefusedError } from "../../src/models/config/define-runtime-isolation.js";
import {
  DISPOSABLE_PROFILE_WORKSPACE_ENV, RUNTIME_PROFILE_ENV, SEEDED_LAUNCH_ENV, windowsLocalApplicationData, workerBootstrapEnvironment,
} from "../../src/models/config/secrets.js";
import type { DashboardLauncherOptions } from "./dashboard.js";

const INTERACTIVE_ROOT = new URL("../seeds/interactive-dashboard.ts", import.meta.url);
const INTERACTIVE_PRELOAD = new URL("../seeds/interactive-preload.ts", import.meta.url).href;
const SEEDED_ROOT = new URL("../../src/backend/app/bootstrap/seeded-dashboard.ts", import.meta.url);

export function seededBackendArguments(interactive: true | undefined): readonly string[] {
  const loader = interactive === true ? ["--import", INTERACTIVE_PRELOAD] : [];
  return [...workerExecArgv(["--conditions=development", ...loader]), fileURLToPath(interactive === true ? INTERACTIVE_ROOT : SEEDED_ROOT)];
}

export function seededChildEnvironment(options: DashboardLauncherOptions): NodeJS.ProcessEnv | undefined {
  if (options.seeded === undefined) {
    if (options.interactive === true) throw new SeededLaunchRefusedError("launch", "--interactive requires --seeded");
    return undefined;
  }
  const seeded = validateSeededLaunch(defineSeededLaunch(options.seeded));
  if ((options.mode !== undefined && options.mode !== "dashboard") || options.profile === "production" || options.copySignin !== undefined) {
    throw new SeededLaunchRefusedError("launch", "requires the combined dashboard on a non-production checkout");
  }
  return { ...workerBootstrapEnvironment(), [RUNTIME_PROFILE_ENV]: options.profile ?? "development", [DISPOSABLE_PROFILE_WORKSPACE_ENV]: undefined,
    [SEEDED_LAUNCH_ENV]: JSON.stringify(seeded),
    ...(options.interactive === true ? { HOME: `${seeded.storeDirectory}.home` } : {}),
    ...(process.platform === "win32" ? { LOCALAPPDATA: windowsLocalApplicationData() } : {}) };
}
