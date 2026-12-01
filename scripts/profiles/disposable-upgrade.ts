import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { applicationDataWorkspace, disposableProfileWorkspace } from "../../src/backend/app/config/runtime-isolation.js";
import { acquireRuntimeLifetimeLock } from "../../src/backend/storage/admission/lifetime-lock.js";
import { DISPOSABLE_PROFILE_WORKSPACE_ENV } from "../../src/models/config/secrets.js";
import { runtimeProfiles } from "../../src/models/config/define-runtime-isolation.js";
import { runDevDashboard } from "../dev/dashboard.js";
import { copyDisposableProfile, rebindControlWorkspace } from "../verify/prelogin-rehearsal.js";

parseArgs();
if (disposableProfileWorkspace !== undefined) throw new Error("disposable-upgrade-source-refused");

const profile = "development";
const source = applicationDataWorkspace(undefined, profile);
const lock = await acquireRuntimeLifetimeLock(runtimeProfiles[profile].lockPort);
let workspace: string;
try {
  if (realpathSync(source) !== source) throw new Error("disposable-upgrade-source-refused");
  workspace = mkdtempSync(join(realpathSync(tmpdir()), "relay-upgrade-"));
  process.stdout.write(`Disposable profile: ${workspace}\n`);
  copyDisposableProfile(source, workspace, "tracker");
  rebindControlWorkspace(workspace, workspace);
} finally { await lock.close(); }

process.env[DISPOSABLE_PROFILE_WORKSPACE_ENV] = workspace;
process.exitCode = await runDevDashboard({ mode: "backend", profile, frontendOwnerFile: join(workspace, "frontend-owner") });
