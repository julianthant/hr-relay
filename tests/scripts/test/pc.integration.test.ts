import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { pcResultSchema, runPc, type PcHost } from "../../../scripts/test/pc.js";

const green = "tests/models/a.test.ts";
const red = "tests/backend/b.integration.test.ts";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "relay-pc-run-")));
  roots.push(base);
  const root = join(base, "checkout");
  const workflow = join(root, ".github/workflows/checks.yml");
  mkdirSync(dirname(workflow), { recursive: true });
  writeFileSync(workflow, 'env:\n  RELAY_TEST_RAM_MB: "2048"\n  RELAY_TEST_TIME_SCALE: "2.5"\n');
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "--quiet");
  git("add", ".");
  git("-c", "user.name=PC fixture", "-c", "user.email=pc@example.invalid", "commit", "--quiet", "-m", "base");
  const commands: string[][] = [];
  const resultFile = join(base, "result.json");
  const host: PcHost = {
    root, resultFile, tempParent: base, env: {},
    run: async (program, args) => {
      commands.push([program, ...args]);
      const listing = args.find(arg => arg.startsWith("--json="))?.slice("--json=".length);
      if (listing) writeFileSync(listing, JSON.stringify([green, red].map(file => ({ file: join(root, file) }))));
      const report = args.find(arg => arg.startsWith("--outputFile.json="))?.slice("--outputFile.json=".length);
      if (!report) return 0;
      const ran = [green, red].filter(file => args.includes(file));
      writeFileSync(report, JSON.stringify({ testResults: ran.map(file => ({
        name: join(root, file), status: file === red ? "failed" : "passed", message: "",
        assertionResults: [{ failureMessages: file === red ? [`Error: boom in ${root}\n    at ${root}/x.ts:1:1`] : [] }],
      })) }));
      return ran.includes(red) ? 1 : 0;
    },
  };
  return { host, commands, sha: git("rev-parse", "HEAD"), read: () => pcResultSchema.parse(JSON.parse(readFileSync(resultFile, "utf8"))) };
}

describe("full-suite run command", () => {
  it("writes a strict result listing each red file with its first error", async () => {
    const f = fixture();
    await expect(runPc(["--sha", f.sha], f.host)).resolves.toBe(1);
    expect(f.read()).toMatchObject({ sha: f.sha, counts: { files: 2, passed: 1, failed: 1 }, files: [
      { path: red, status: "fail", error: "Error: boom in <root>\n    at <root>/x.ts:1:1" },
      { path: green, status: "pass", error: null, fingerprint: null },
    ] });
  });

  it("reruns only the named files at the same SHA with the same result schema", async () => {
    const f = fixture();
    await expect(runPc(["--sha", f.sha, "--files", green], f.host)).resolves.toBe(0);
    expect(f.read()).toMatchObject({ sha: f.sha, counts: { files: 1, passed: 1, failed: 0 } });
    expect(f.commands.at(-1)).toContain(green);
    expect(f.commands.at(-1)).not.toContain(red);
  });

  it("accepts --sha appended after --files, as the Fleet loop appends it", async () => {
    const f = fixture();
    await expect(runPc(["--files", green, "--sha", f.sha], f.host)).resolves.toBe(0);
    expect(f.read().counts.files).toBe(1);
  });

  it("refuses a HEAD that differs from --sha before running anything", async () => {
    const f = fixture();
    await expect(runPc(["--sha", "0".repeat(40)], f.host)).resolves.toBe(2);
    expect(f.commands).toEqual([]);
    expect(existsSync(join(dirname(f.host.root), "result.json"))).toBe(false);
  });

  it.each([[[]], [["--sha", "abc"]], [["--files", green]]])("reports could-not-run for arguments %j", async argv => {
    const f = fixture();
    await expect(runPc(argv, f.host)).resolves.toBe(2);
    expect(f.commands).toEqual([]);
  });

  it("reports could-not-run when preparation fails", async () => {
    const f = fixture();
    await expect(runPc(["--sha", f.sha], { ...f.host, run: async () => 1 })).resolves.toBe(2);
  });
});
