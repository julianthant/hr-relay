import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { importProfileLibrary } from "../../../scripts/profiles/profile-copy.js";
import { runBranchCopy } from "../../../scripts/profiles/branch-copy.js";
import { rehearsalControlFiles } from "../../../scripts/verify/prelogin-rehearsal.js";
import { branchProfilesRoot, currentApplicationDataHostFacts, installedApplicationDataWorkspace, validatePreviewStoreDirectory } from "../../../src/backend/app/config/launch-workspace.js";
import { acquireRuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { branchProfilePorts, runtimeProfiles } from "../../../src/models/config/define-runtime-isolation.js";

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

function fixture() {
  const homeDirectory = realpathSync(mkdtempSync(join(tmpdir(), "branch-copy-")));
  homes.push(homeDirectory);
  const host = process.platform === "win32"
    ? { platform: "win32", localAppData: homeDirectory } as const
    : { platform: "darwin", homeDirectory } as const;
  const source = installedApplicationDataWorkspace(host, "development");
  for (const file of rehearsalControlFiles) {
    mkdirSync(dirname(join(source, file)), { recursive: true });
    writeFileSync(join(source, file), JSON.stringify({ workspace: source }));
  }
  const root = join(dirname(source), "Relay-branches");
  const registry = join(root, "registry.json");
  const options = { host, branch: "task/one", remove: false, acquire: () => acquireRuntimeLifetimeLock(0) };
  return { source, root, registry, options };
}

it("rebinds only the clone, preserves repeat data and frees a stopped branch's block", async () => {
  const { source, root, registry, options } = fixture();
  const first = await runBranchCopy(options);
  const folder = join(root, "branch-task-one");
  expect(first).toContain(folder);
  for (const file of rehearsalControlFiles) {
    expect(readFileSync(join(source, file), "utf8")).toBe(JSON.stringify({ workspace: source }));
    expect(JSON.parse(readFileSync(join(folder, file), "utf8"))).toEqual({ workspace: folder });
  }
  const bytes = readFileSync(registry);
  writeFileSync(join(folder, "local"), "saved");
  expect(await runBranchCopy(options)).toBe(first);
  expect(readFileSync(registry)).toEqual(bytes);
  expect(readFileSync(join(folder, "local"), "utf8")).toBe("saved");
  const empty = join(folder, "empty");
  mkdirSync(empty);
  expect(() => validatePreviewStoreDirectory(empty, options.host)).toThrow("storeDirectory");
  await expect(runBranchCopy({ ...options, branch: "task-one" })).rejects.toThrow(/task-one.*task\/one/u);
  const next = await runBranchCopy({ ...options, branch: "task/two" });
  expect(next).toContain(`backend ${String(branchProfilePorts.first + 4)}`);
  await runBranchCopy({ ...options, remove: true });
  expect(existsSync(folder)).toBe(false);
  await expect(runBranchCopy({ ...options, remove: true })).rejects.toThrow("unregistered");
  expect(await runBranchCopy({ ...options, branch: "next" })).toContain(`backend ${String(branchProfilePorts.first)}`);
});

it("refuses a running source or branch before changing its data", async () => {
  const { options, registry } = fixture();
  const held = await acquireRuntimeLifetimeLock(0);
  const ports: number[] = [];
  const acquire = (port: number) => { ports.push(port); return acquireRuntimeLifetimeLock(held.port); };
  try {
    await expect(runBranchCopy({ ...options, acquire })).rejects.toThrow("development");
    expect(ports).toEqual([runtimeProfiles.development.lockPort]);
    expect(existsSync(registry)).toBe(false);
    await runBranchCopy(options);
    const bytes = readFileSync(registry);
    await expect(runBranchCopy({ ...options, remove: true, acquire })).rejects.toThrow("profile-running");
    expect(readFileSync(registry)).toEqual(bytes);
  } finally { await held.close(); }
});

it.each(["main", "production", "staging", "development", "../escape"])("refuses branch copy %s", async branch => {
  const { options } = fixture();
  await expect(runBranchCopy({ ...options, branch })).rejects.toThrow("branch-refused");
  await expect(runBranchCopy({ ...options, branch, remove: true })).rejects.toThrow("branch-refused");
});

it.each(["{", '{"schemaVersion":2,"profiles":[]}', '{"schemaVersion":1,"profiles":[],"extra":1}'])("preserves invalid registry %s", async bytes => {
  const { options, registry, root } = fixture();
  mkdirSync(root);
  writeFileSync(registry, bytes);
  await expect(runBranchCopy(options)).rejects.toThrow("registry-invalid");
  expect(readFileSync(registry, "utf8")).toBe(bytes);
});

it("keeps a substituted folder and its registration intact", async () => {
  const { root, registry, options } = fixture();
  await runBranchCopy(options);
  const bytes = readFileSync(registry);
  const marker = join(root, "branch-task-one", ".relay-branch");
  writeFileSync(marker, "replacement");
  await expect(runBranchCopy({ ...options, remove: true })).rejects.toThrow("branch-owner-mismatch");
  expect(readFileSync(marker, "utf8")).toBe("replacement");
  expect(readFileSync(registry)).toEqual(bytes);
});

it("refuses an overflowing allocation without rewriting the full registry", async () => {
  const { root, registry, options } = fixture();
  const { first, last } = branchProfilePorts;
  const profiles = Array.from({ length: (last - first + 1) / 4 }, (_, index) => {
    const port = first + index * 4;
    return {
      id: randomUUID(),
      binding: {
        branch: String(index), folder: `branch-${String(index)}`, profile: "development",
        backendPort: port, lockPort: port + 1, launcherLockPort: port + 2, frontendPort: port + 3,
      },
    };
  });
  mkdirSync(root);
  const bytes = JSON.stringify({ schemaVersion: 1, profiles });
  writeFileSync(registry, bytes);
  await expect(runBranchCopy(options)).rejects.toThrow(`branch-ports-exhausted: ${String(first)}-${String(last)}`);
  expect(readFileSync(registry, "utf8")).toBe(bytes);
});

it.each([{ folder: "../Relay" }, { lockPort: 3943 }, { frontendPort: 18004 }, { profile: "production" }])(
  "rejects an altered launch binding %j before removal", async change => {
    const { options, registry, root } = fixture();
    mkdirSync(root);
    const binding = {
      branch: options.branch, folder: "branch-task-one", profile: "development",
      backendPort: 18000, lockPort: 18001, launcherLockPort: 18002, frontendPort: 18003, ...change,
    };
    const bytes = JSON.stringify({ schemaVersion: 1, profiles: [{ id: randomUUID(), binding }] });
    writeFileSync(registry, bytes);
    await expect(runBranchCopy({ ...options, remove: true })).rejects.toThrow("registry-invalid");
    expect(readFileSync(registry, "utf8")).toBe(bytes);
  },
);

it("refuses branch library imports before reading source backups or opening the target", async () => {
  const lock = await acquireRuntimeLifetimeLock(0);
  try {
    const targetWorkspace = join(branchProfilesRoot(currentApplicationDataHostFacts()), "branch-example");
    await expect(importProfileLibrary({
      sourceWorkspace: tmpdir(), targetWorkspace, sourceProfile: randomUUID(),
    }, lock)).rejects.toThrow("destination-not-isolated");
  } finally { await lock.close(); }
});
