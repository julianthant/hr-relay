import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { RUNTIME_PROFILE_ENV } from "../../../../src/models/config/secrets.js";

export async function runFreshStore() {
  const run = promisify(execFile);
  const child = run(process.execPath, [
    "--import", "tsx", "scripts/bench/run-detail-lane.ts", "--seeded", "--seed-runs", "913",
  ], {
    env: { ...process.env, [RUNTIME_PROFILE_ENV]: "development" },
    timeout: 170_000, maxBuffer: 16 * 1024 * 1024,
  });
  child.child.stderr?.pipe(process.stderr, { end: false });
  return (await child).stdout;
}
