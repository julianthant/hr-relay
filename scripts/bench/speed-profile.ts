import { benchDirectory, benchGit, buildSpeedProfile } from "./profile-launch.js";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DISPOSABLE_PROFILE_WORKSPACE_ENV, RUNTIME_PROFILE_ENV } from "../../src/models/config/secrets.js";
import { createInterface } from "node:readline/promises";
import { requireOperatorTerminal, speedOptions, speedReport } from "./speed-profile-report.js";

const options = speedOptions(process.argv.slice(2));
requireOperatorTerminal(process.platform, process.env.CI, process.stdin.isTTY);
const terminal = createInterface({ input: process.stdin, output: process.stdout });
try {
  const answer = await terminal.question("Operator only. Start the speed profile? [y/N] ");
  if (answer.trim().toLowerCase() !== "y") throw new Error("speed-profile-declined");
} finally {
  terminal.close();
}
process.env[RUNTIME_PROFILE_ENV] = "development";
if (options.mode.kind === "seeded") delete process.env[DISPOSABLE_PROFILE_WORKSPACE_ENV];
const stop = new AbortController();
const interrupt = () => { stop.abort(new Error("speed-profile-interrupted")); };
process.on("SIGINT", interrupt);
process.on("SIGTERM", interrupt);
try {
  const commit = benchGit();
  buildSpeedProfile(options.packaged);
  const { measureSpeed } = await import("./speed-profile-run.js");
  const result = await measureSpeed(options, stop.signal);
  const report = { commit, ...options, ...result };
  const output = join(benchDirectory("relay-speed-"), "report.json");
  writeFileSync(output, JSON.stringify(report, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  process.stdout.write(`${speedReport(report)}\n${result.stages.map(stage => `${stage.name} ${String(stage.ms)} ms`).join("\n")}\nReport: ${output}\n`);
  if (result.rows.some(row => row.verdict === "FAIL")) process.exitCode = 1;
} finally {
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", interrupt);
}
