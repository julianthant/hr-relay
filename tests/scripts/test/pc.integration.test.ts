import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, it } from "vitest";
import { NATIVE_FILES } from "../../../scripts/test/ci-files.js";

it("uses a moved Vitest bin and writes a monotonic PC receipt when the wall clock moves backward", () => {
  const root = mkdtempSync(join(tmpdir(), "relay-pc-clock-"));
  try {
    const nodeModules = join(root, "node_modules");
    mkdirSync(join(nodeModules, "vitest/bin"), { recursive: true });
    for (const pkg of ["tsx", "zod", "esbuild"]) symlinkSync(resolve("node_modules", pkg), join(nodeModules, pkg), "junction");
    for (const file of ["scripts/test/pc.ts", "scripts/test/ci-files.ts", "scripts/test/scope-files.ts", "scripts/test/pc-source.ts",
      "src/rules/time/clock.ts", "src/rules/identity/ids.ts"]) {
      const target = join(root, file);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(file, target);
    }
    writeFileSync(join(root, "package.json"), '{"type":"module"}');
    writeFileSync(join(nodeModules, "vitest/package.json"), '{"bin":{"vitest":"./bin/moved-cli.mjs"}}');
    const listing = JSON.stringify([{ file: join(root, NATIVE_FILES[0]) }]);
    writeFileSync(join(nodeModules, "vitest/bin/moved-cli.mjs"), `
      import { writeFileSync } from "node:fs";
      if (process.argv[2] !== "list" || process.env.RELAY_TEST_NATIVE !== "1") process.exit(1);
      const destination = process.argv.find(arg => arg.startsWith("--json=")).slice(7);
      writeFileSync(destination, ${JSON.stringify(listing)});
    `);
    writeFileSync(join(root, "wall-clock.mjs"), `
      let wall = 1793683200000;
      Date.now = () => (wall -= 60000);
    `);
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    const result = spawnSync(process.execPath, ["--import", "tsx", "--import", "./wall-clock.mjs", "scripts/test/pc.ts"],
      { cwd: root, env: { ...process.env, RELAY_TEST_HOST: "fixture.invalid" }, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("skipping 1 native file(s)");
    expect(result.stdout).toContain("no portable affected files");
    const receipts = join(root, ".work/test-pc");
    const [run] = readdirSync(receipts);
    const receipt: unknown = JSON.parse(readFileSync(join(receipts, run, "result.json"), "utf8"));
    const numericDuration: unknown = expect.any(Number);
    expect(receipt).toMatchObject({ exitCode: 0, files: [], durationMs: numericDuration });
    if (!receipt || typeof receipt !== "object" || !("durationMs" in receipt)) throw new Error("Missing PC receipt duration");
    expect(receipt.durationMs).toBeGreaterThanOrEqual(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
