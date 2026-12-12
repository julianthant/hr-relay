import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DISPOSABLE_PROFILE_WORKSPACE_ENV, RUNTIME_PROFILE_ENV, workerBootstrapEnvironment } from "../../src/models/config/secrets.js";
import { verifySpeedCustody } from "./speed-profile-custody.js";
import { speedOptions, speedReport } from "./speed-profile-report.js";

const options = speedOptions(process.argv.slice(2));
await verifySpeedCustody();
process.env[RUNTIME_PROFILE_ENV] = "development";
if (options.mode.kind === "seeded") delete process.env[DISPOSABLE_PROFILE_WORKSPACE_ENV];
const stop = new AbortController();
const interrupt = () => { stop.abort(new Error("speed-profile-interrupted")); };
process.on("SIGINT", interrupt);
process.on("SIGTERM", interrupt);
try {
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const build = options.packaged ? ["app:package:mac", "--", process.arch] : ["web:build"];
  execFileSync("npm", ["run", ...build], { env: workerBootstrapEnvironment(), stdio: "inherit" });
  const { measureSpeed } = await import("./speed-profile-run.js");
  await verifySpeedCustody();
  const result = await measureSpeed(options, stop.signal);
  const report = { commit, ...options, ...result };
  const output = join(mkdtempSync(join(realpathSync(tmpdir()), "relay-speed-")), "report.json");
  writeFileSync(output, JSON.stringify(report, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  process.stdout.write(`${speedReport(report)}\n${result.stages.map(stage => `${stage.name} ${String(stage.ms)} ms`).join("\n")}\nReport: ${output}\n`);
  if (result.rows.some(row => row.verdict === "FAIL")) process.exitCode = 1;
} finally {
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", interrupt);
}
