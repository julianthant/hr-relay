import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { npmCommand } from "../../../scripts/ci/npm-command.js";
import project from "../../../package.json" with { type: "json" };

it.skipIf(process.platform !== "win32")("builds one Setup and starts the installed backend as a standard user", { timeout: 840_000 }, () => {
  const { command, args } = npmCommand(["run", "app:package:win"]);
  execFileSync(command, args, {
    env: { ...process.env, NODE_ENV: "production", NODE_OPTIONS: undefined },
    timeout: 600_000, stdio: "inherit",
  });
  const folder = resolve("dist/windows-package");
  const setup = `Relay-${project.version}-win-x64-Setup.exe`;
  expect(readdirSync(folder)).toEqual([setup]);
  execFileSync("pwsh.exe", ["-NoProfile", "-NonInteractive", "-File", resolve("tests/support/helpers/windows-package.ps1"),
    resolve(folder, setup)], { timeout: 210_000, stdio: "inherit" });
});
