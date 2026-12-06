import { mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { everydayHistory } from "../../../scripts/seeds/everyday.js";
import { signUpSeedProfile } from "../../../scripts/seeds/seed-profile.js";
import { isDirectExecution } from "../../../scripts/test/scope-files.js";
import { PREVIEW_FOLDER_MARKERS } from "../../../src/backend/app/config/launch-workspace.js";
import { useCopySigninFixtureWorkspace } from "../../../src/backend/app/config/runtime-isolation.js";
import type { RuntimeAdmission } from "../../../src/backend/storage/admission/admission.js";
import { acquireEntrypointAdmission } from "../../../src/backend/storage/admission/bootstrap-admission.js";
import { acquireRuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { withOperationProof } from "../../../src/backend/storage/configuration/credential-safe-file.js";
import { seedPreviewHistory } from "../../../src/backend/storage/maintenance/isolated-history-import.js";

export const refusalProbePath = fileURLToPath(import.meta.url);
export const REFUSAL_CASES = ["unmarked", "symlinked-marker", "installed-workspace", "mismatched-workspace", "shared-admission"] as const;
type RefusalCase = (typeof REFUSAL_CASES)[number];

const now = new Date("2026-11-24T20:00:00.000Z");
const temporaryDirectory = () => realpathSync(mkdtempSync(join(realpathSync(tmpdir()), "relay-refusal-")));

function prepare(refusal: RefusalCase) {
  const directory = temporaryDirectory(), marker = join(directory, PREVIEW_FOLDER_MARKERS.store);
  if (refusal === "symlinked-marker") {
    writeFileSync(join(directory, "target"), "");
    symlinkSync(join(directory, "target"), marker);
  } else if (refusal !== "unmarked") writeFileSync(marker, "", { mode: 0o600 });
  if (refusal === "installed-workspace") return { directory, workspace: join(realpathSync(tmpdir()), "..", "relay-installed-profile") };
  if (refusal !== "mismatched-workspace") return { directory, workspace: directory };
  const other = temporaryDirectory();
  writeFileSync(join(other, PREVIEW_FOLDER_MARKERS.store), "", { mode: 0o600 });
  return { directory, workspace: other };
}

async function refusalName(admission: RuntimeAdmission, workspace: string, profileId: string): Promise<string> {
  try {
    await withOperationProof(() => seedPreviewHistory(admission, workspace, everydayHistory(now, profileId)));
    return "no-refusal";
  } catch (error) { return error instanceof Error ? error.name : "unknown"; }
}

async function attemptWith(machine: RuntimeAdmission, refusal: RefusalCase, workspace: string): Promise<string> {
  if (refusal === "shared-admission") return refusalName(machine, workspace, "shared");
  const profileId = await signUpSeedProfile(machine, now.toISOString());
  const admission = machine.admitProfile(profileId);
  try { return await refusalName(admission, workspace, profileId); } finally { admission.release(); }
}

async function attempt(refusal: RefusalCase): Promise<string> {
  const { directory, workspace } = prepare(refusal);
  useCopySigninFixtureWorkspace(directory);
  const lifetime = await acquireRuntimeLifetimeLock(0);
  try {
    const machine = acquireEntrypointAdmission(directory, refusal === "shared-admission" ? "shared" : "exclusive", lifetime);
    try { return `${directory} ${await attemptWith(machine, refusal, workspace)}`; } finally { machine.release(); }
  } finally { await lifetime.close(); }
}

if (isDirectExecution(import.meta.url)) {
  const refusal = REFUSAL_CASES.find(name => name === process.argv[2]);
  if (refusal === undefined) throw new Error("refusal probe requires a known case");
  process.stdout.write(`refusal-result ${await attempt(refusal)}\n`);
}
