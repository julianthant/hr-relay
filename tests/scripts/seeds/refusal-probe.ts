import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { everydayHistory } from "../../../scripts/seeds/everyday.js";
import { signUpSeedProfile } from "../../../scripts/seeds/seed-profile.js";
import { isDirectExecution } from "../../../scripts/test/scope-files.js";
import { currentApplicationDataHostFacts, installedApplicationDataWorkspace, PREVIEW_FOLDER_MARKERS } from "../../../src/backend/app/config/launch-workspace.js";
import { useCopySigninFixtureWorkspace } from "../../../src/backend/app/config/runtime-isolation.js";
import type { RuntimeAdmission } from "../../../src/backend/storage/admission/admission.js";
import { acquireEntrypointAdmission } from "../../../src/backend/storage/admission/bootstrap-admission.js";
import { acquireRuntimeLifetimeLock, type RuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { withOperationProof } from "../../../src/backend/storage/configuration/credential-safe-file.js";
import { seedPreviewHistory } from "../../../src/backend/storage/maintenance/isolated-history-import.js";

export const refusalProbePath = fileURLToPath(import.meta.url);
const REFUSAL_CASES = ["unmarked", "symlinked-marker", "installed-workspace", "mismatched-workspace", "shared-admission"] as const;
type RefusalCase = (typeof REFUSAL_CASES)[number];
/** The refusal each destination must raise, by message fragment. */
export const REFUSALS: Readonly<Record<RefusalCase, string>> = {
  unmarked: "preview-store-holds-unmarked-content",
  "symlinked-marker": "preview-seed-destination-refused",
  "installed-workspace": "preview-store-must-be-a-canonical-temporary-directory",
  "mismatched-workspace": "preview-seed-destination-refused",
  "shared-admission": "runtime-admission: exclusive offline admission required",
};

const now = new Date("2026-11-24T20:00:00.000Z");
const temporaryDirectory = () => realpathSync(mkdtempSync(join(realpathSync(tmpdir()), "relay-refusal-")));

function prepare(refusal: RefusalCase) {
  const directory = temporaryDirectory(), marker = join(directory, PREVIEW_FOLDER_MARKERS.store);
  if (refusal === "symlinked-marker") {
    writeFileSync(join(directory, "target"), "");
    symlinkSync(join(directory, "target"), marker);
  } else if (refusal !== "unmarked") writeFileSync(marker, "", { mode: 0o600 });
  if (refusal === "installed-workspace") return { directory, workspace: installedApplicationDataWorkspace(currentApplicationDataHostFacts(), "production") };
  if (refusal !== "mismatched-workspace") return { directory, workspace: directory };
  const other = temporaryDirectory();
  writeFileSync(join(other, PREVIEW_FOLDER_MARKERS.store), "", { mode: 0o600 });
  return { directory, workspace: other, other };
}

function describeRefusal(error: unknown): string {
  if (!(error instanceof Error)) return "unknown";
  return error.cause instanceof Error ? `${error.message} | ${error.cause.message}` : error.message;
}

async function refusalOf(admission: RuntimeAdmission, workspace: string, profileId: string): Promise<string> {
  try {
    await withOperationProof(() => seedPreviewHistory(admission, workspace, everydayHistory(now, profileId)));
    return "no-refusal";
  } catch (error) { return describeRefusal(error); }
}

async function attemptWith(machine: RuntimeAdmission, workspace: string): Promise<string> {
  const profileId = await signUpSeedProfile(machine, now.toISOString());
  const admission = machine.profiles.admitProfile(profileId);
  try { return await refusalOf(admission, workspace, profileId); } finally { admission.release(); }
}

async function attemptShared(directory: string, workspace: string, lifetime: RuntimeLifetimeLock): Promise<string> {
  const exclusive = acquireEntrypointAdmission(directory, "exclusive", lifetime);
  let profileId: string;
  try { profileId = await signUpSeedProfile(exclusive, now.toISOString()); } finally { exclusive.release(); }
  const machine = acquireEntrypointAdmission(directory, "shared", lifetime);
  try {
    const admission = machine.profiles.admitProfile(profileId);
    try { return await refusalOf(admission, workspace, profileId); } finally { admission.release(); }
  } finally { machine.release(); }
}

async function attempt(refusal: RefusalCase): Promise<string> {
  const { directory, workspace, other } = prepare(refusal);
  useCopySigninFixtureWorkspace(directory);
  const lifetime = await acquireRuntimeLifetimeLock(0);
  try {
    if (refusal === "shared-admission") return `${directory} ${await attemptShared(directory, workspace, lifetime)}`;
    const machine = acquireEntrypointAdmission(directory, "exclusive", lifetime);
    try { return `${directory} ${await attemptWith(machine, workspace)}`; } finally { machine.release(); }
  } finally {
    await lifetime.close();
    if (other !== undefined) rmSync(other, { recursive: true, force: true });
  }
}

if (isDirectExecution(import.meta.url)) {
  const refusal = REFUSAL_CASES.find(name => name === process.argv[2]);
  if (refusal === undefined) throw new Error("refusal probe requires a known case");
  process.stdout.write(`refusal-result ${await attempt(refusal)}\n`);
}
