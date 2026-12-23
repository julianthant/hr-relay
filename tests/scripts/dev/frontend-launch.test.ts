import { userInfo } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { windowArguments } from "../../../scripts/dev/frontend-launch.js";

const ROOT = join("/", "checkout");
const binding = { branch: "task/demo", folder: "branch-task-demo", profile: "development",
  backendPort: 18000, lockPort: 18001, launcherLockPort: 18002, frontendPort: 18003 } as const;
const branch = { id: "10000000-0000-4000-8000-000000000001", binding, workspace: join("/", "branches", binding.folder) };
const seeded = { storeDirectory: join("/", "sample", "store"), backendPort: 19001, lockPort: 19002, frontendPort: 19003 };

it.each([
  { title: "a branch copy", target: { profile: "development", branch }, port: 18003, data: join(branch.workspace, "electron") },
  { title: "sample data", target: { profile: "development", seeded }, port: 19003, data: `${seeded.storeDirectory}.electron` },
] as const)("attaches the window of $title to its own address and folder", ({ target, port, data }) => {
  expect(windowArguments(ROOT, target)).toEqual([join(ROOT, "electron", "dev-window.ts"),
    `--relay-window=http://127.0.0.1:${String(port)}`, `--user-data-dir=${data}`]);
});

it.skipIf(process.platform === "win32").each([
  { profile: "staging", port: 5175, namespace: "Relay-staging" },
  { profile: "development", port: 5176, namespace: "Relay-development" },
] as const)("keeps the $profile window out of the installed app's folder", ({ profile, port, namespace }) => {
  expect(windowArguments(ROOT, { profile }).slice(1)).toEqual([`--relay-window=http://127.0.0.1:${String(port)}`,
    `--user-data-dir=${join(userInfo().homedir, "Library", "Application Support", namespace, "electron")}`]);
});

it("refuses a production window", () => {
  expect(() => windowArguments(ROOT, { profile: "production" })).toThrow("never opens production");
});
