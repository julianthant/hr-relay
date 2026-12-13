import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { registeredBranch } from "../../../../src/backend/app/config/branch-registry.js";
import { DISPOSABLE_PROFILE_CLONE_MARKER } from "../../../../src/backend/storage/configuration/duo-signing.js";
import { BRANCH_BINDING_ENV, readRuntimeProfile, RUNTIME_PROFILE_ENV, workerBootstrapEnvironment } from "../../../../src/models/config/secrets.js";

const binding = { branch: "task/demo", profile: "development", folder: "branch-task-demo",
  backendPort: 18000, lockPort: 18001, launcherLockPort: 18002, frontendPort: 18003 };
const row = { id: randomUUID(), binding };
const root = () => mkdtempSync(join(realpathSync(tmpdir()), "branch-launch-"));
let directory: string;
afterEach(() => { if (directory) rmSync(directory, { recursive: true, force: true }); });

function prepare() {
  directory = root();
  const workspace = join(directory, binding.folder);
  mkdirSync(workspace);
  writeFileSync(join(directory, "registry.json"), JSON.stringify({ schemaVersion: 1, profiles: [row] }));
  writeFileSync(join(workspace, ".relay-branch"), JSON.stringify(row));
  writeFileSync(join(workspace, DISPOSABLE_PROFILE_CLONE_MARKER), "");
  return workspace;
}

it("preserves the registered development-class binding and workspace through worker bootstrap", () => {
  const workspace = prepare();
  const env = workerBootstrapEnvironment({ [RUNTIME_PROFILE_ENV]: "branch:task/demo", [BRANCH_BINDING_ENV]: JSON.stringify(row) });
  expect(readRuntimeProfile(env)).toBe("development");
  expect(registeredBranch(directory, binding.branch, env[BRANCH_BINDING_ENV])).toEqual({ ...row, workspace });
});

it.each([
  ["binding", undefined], ["binding", "{"], ["id", JSON.stringify({ ...row, id: randomUUID() })],
  ["folder", JSON.stringify({ ...row, binding: { ...binding, folder: "Relay" } })],
  ["backendPort", JSON.stringify({ ...row, binding: { ...binding, backendPort: 18004, lockPort: 18005, launcherLockPort: 18006, frontendPort: 18007 } })],
] as const)("rejects an invalid launch field %s (%s)", (field, raw) => {
  prepare();
  expect(() => registeredBranch(directory, binding.branch, raw)).toThrow(expect.objectContaining({
    name: "BranchProfileRefusedError", message: expect.stringContaining(field),
  }));
});

it.each([".relay-branch", DISPOSABLE_PROFILE_CLONE_MARKER])("requires the intact %s marker", marker => {
  rmSync(join(prepare(), marker));
  expect(() => registeredBranch(directory, binding.branch, JSON.stringify(row))).toThrow(/marker/u);
});
