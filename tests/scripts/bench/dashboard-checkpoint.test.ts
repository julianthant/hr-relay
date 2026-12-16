import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";

const entry = join(import.meta.dirname, "../../../scripts/bench/dashboard-checkpoint.ts");
const hooks = mkdtempSync(join(realpathSync(tmpdir()), "relay-checkpoint-entry-test-"));
const watchIsolation = join(hooks, "watch-isolation.mjs");
writeFileSync(watchIsolation, `import { registerHooks } from "node:module";
registerHooks({ load(url, context, next) {
  if (/\\/runtime-isolation\\.ts$/u.test(new URL(url).pathname)) process.stderr.write("runtime-isolation loaded\\n");
  return next(url, context);
} });
`);
afterAll(() => { rmSync(hooks, { recursive: true, force: true }); });

function run(args: readonly string[]) {
  const environment = { ...process.env };
  delete environment.RELAY_RUNTIME_PROFILE;
  delete environment.NODE_OPTIONS;
  return spawnSync(process.execPath, ["--import", "tsx", "--import", watchIsolation, ...args], { env: environment, encoding: "utf8", timeout: 60_000 });
}

it.each([["--seeded", "--help"], ["staging", "--help"]])("parses %s %s without loading runtime isolation, so the selected profile is set first", (...args) => {
  const result = run([entry, ...args]);
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("dashboard-checkpoint.ts --seeded");
  expect(result.stdout).toContain("one browser CPU profile per screen");
  expect(result.stderr).not.toContain("runtime-isolation loaded");
});

it("detects runtime isolation when the run module loads it", () => {
  const runModule = join(import.meta.dirname, "../../../scripts/bench/dashboard-checkpoint-run.ts");
  const result = run(["--input-type=module", "--eval", `await import(${JSON.stringify(runModule)});`]);
  expect(result.stderr).toContain("runtime-isolation loaded");
});
