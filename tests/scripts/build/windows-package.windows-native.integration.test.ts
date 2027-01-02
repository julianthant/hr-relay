import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { npmCommand } from "../../../scripts/ci/npm-command.js";
import { captureNode } from "../../support/helpers/owned-child.js";
import project from "../../../package.json" with { type: "json" };

it.skipIf(process.platform !== "win32")("builds one Setup and starts the installed backend as a standard user", { timeout: 840_000 }, async () => {
  const { command, args } = npmCommand(["run", "app:package:win"]);
  await captureNode(args, {
    env: { ...process.env, NODE_ENV: "production", NODE_OPTIONS: undefined },
    executable: command, timeoutMs: 600_000,
  });
  const folder = resolve("dist/windows-package");
  const setup = `Relay-${project.version}-win-x64-Setup.exe`;
  expect(readdirSync(folder)).toEqual([setup]);
  await captureNode(["-NoProfile", "-NonInteractive", "-File", resolve("tests/support/helpers/windows-package.ps1"),
    resolve(folder, setup)], { executable: "pwsh.exe", env: process.env, timeoutMs: 210_000 });
});
