import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { expect, it, vi } from "vitest";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { searchPartitionDay } from "../../../src/models/dashboard/search-calendar.js";
import { systemClock } from "../../../src/rules/time/clock.js";

const repository = fileURLToPath(new URL("../../..", import.meta.url));

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function seeded(cwd: string, temporary: string, ...args: string[]) {
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), join(cwd, "scripts/dev/dashboard.ts"), "--seeded", ...args], {
    cwd, env: { ...process.env, TMPDIR: temporary, TMP: temporary, TEMP: temporary },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", (text: string) => { stdout += text; });
  child.stderr.setEncoding("utf8").on("data", (text: string) => { stderr += text; });
  const closed = new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => resolve({ code, stderr }));
  });
  return {
    closed,
    stop: () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGINT");
      return closed;
    },
    async ready() {
      const url = await vi.waitUntil(() => {
        assert.equal(child.exitCode, null, stdout + stderr);
        assert.equal(child.signalCode, null, stdout + stderr);
        return /http:\/\/127\.0\.0\.1:\d+\//u.exec(stripVTControlCharacters(stdout))?.[0];
      }, { timeout: 170_000 });
      assert.ok(url, stdout + stderr);
      return url;
    },
  };
}

async function expectBuiltDashboard(url: string): Promise<void> {
  const response = await fetch(url);
  expect(response.status).toBe(200);
  const asset = /src="(\/assets\/[^"]+\.js)"/u.exec(await response.text())?.[1];
  assert.ok(asset, "the served HTML references a built JavaScript asset");
  expect((await fetch(new URL(asset, url))).status).toBe(200);
  const state = await fetch(new URL("/api/v1/profile/state", url));
  expect(state.status).toBe(200);
  expect(await state.json()).toMatchObject({ state: "active" });
}

function makeScenarioBranch(holding: string): string {
  const source = join(holding, "source");
  git(holding, "clone", "--shared", "--quiet", repository, source);
  git(source, "switch", "-c", "seeded-scenario-branch");
  const scenarios = join(source, "scripts/seeds/scenarios.ts");
  const contents = readFileSync(scenarios, "utf8");
  assert.ok(contents.includes("  empty: seedScenario"));
  writeFileSync(scenarios, contents.replace("  empty: seedScenario", '  "branch-only": seedScenario'));
  git(source, "add", "scripts/seeds/scenarios.ts");
  git(source, "-c", "user.name=Seeded", "-c", "user.email=seeded@example.test", "commit", "-qm", "Name a scenario for this branch");
  git(source, "switch", "-C", "staging", "HEAD^");
  symlinkSync(join(repository, "node_modules"), join(source, "node_modules"), "junction");
  return source;
}

function makeUnsupportedRef(source: string, sentinel: string): void {
  git(source, "switch", "-q", "-c", "seeded-unsupported-ref", "seeded-scenario-branch");
  git(source, "rm", "-q", "scripts/dev/seeded-serve.ts");
  writeFileSync(join(source, "scripts/dev/dashboard.ts"), `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(sentinel)}, "installed startup");\nexport const runDevDashboard = () => Promise.resolve(0);\n`);
  git(source, "add", "scripts/dev/dashboard.ts");
  git(source, "-c", "user.name=Seeded", "-c", "user.email=seeded@example.test", "commit", "-qm", "Drop seeded serving");
  git(source, "switch", "-q", "staging");
}

function seededPaths(temporary: string): string[] {
  return readdirSync(temporary).filter(path => path.startsWith("relay-seeded-"));
}

it("lists available values for an unknown ref or scenario and removes temporary data", async () => {
  const temporary = mkdtempSync(join(realpathSync(tmpdir()), "relay-seeded-refusal-"));
  try {
    const source = makeScenarioBranch(temporary);
    const unknownRef = await seeded(source, temporary, "--ref", "absent-seeded-ref").closed;
    expect(unknownRef.code).toBe(1);
    expect(unknownRef.stderr).toMatch(/SeededRefNotFoundError.*absent-seeded-ref.*HEAD/su);
    const unknownScenario = await seeded(source, temporary, "--scenario", "absent-scenario").closed;
    expect(unknownScenario.code).toBe(1);
    expect(unknownScenario.stderr).toMatch(/seed-arguments.*absent-scenario.*empty, everyday, needs-you, signed-out/u);
    expect(seededPaths(temporary)).toEqual([]);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}, 30_000);

it("refuses a ref without the seeded-only serve entry before installing or starting it", async () => {
  const temporary = mkdtempSync(join(realpathSync(tmpdir()), "relay-seeded-unsupported-"));
  try {
    const source = makeScenarioBranch(temporary);
    const sentinel = join(temporary, "installed-startup");
    makeUnsupportedRef(source, sentinel);
    const worktrees = git(source, "worktree", "list", "--porcelain");
    const refused = await seeded(source, temporary, "--ref", "seeded-unsupported-ref").closed;
    expect(refused.code).toBe(1);
    expect(refused.stderr).toMatch(/SeededRefUnsupportedError.*seeded-unsupported-ref.*scripts\/dev\/seeded-serve\.ts/su);
    expect(existsSync(sentinel)).toBe(false);
    expect(seededPaths(temporary)).toEqual([]);
    expect(git(source, "worktree", "list", "--porcelain")).toBe(worktrees);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}, 30_000);

it("serves the checkout and a ref side by side and removes both launches on Ctrl-C", async () => {
  const holding = mkdtempSync(join(realpathSync(tmpdir()), "relay-seeded-command-proof-"));
  const running: ReturnType<typeof seeded>[] = [];
  try {
    const source = makeScenarioBranch(holding);
    const temporary = join(holding, "launches");
    mkdirSync(temporary);
    const worktrees = git(source, "worktree", "list", "--porcelain");
    const current = seeded(source, temporary);
    const branch = seeded(source, temporary, "--ref", "seeded-scenario-branch", "--scenario", "branch-only");
    running.push(current, branch);
    const [currentUrl, branchUrl] = await Promise.all([current.ready(), branch.ready()]);
    expect(currentUrl).not.toBe(branchUrl);
    expect(seededPaths(temporary).filter(path => existsSync(join(temporary, path, "store", ".relay-seeded-store")))).toHaveLength(2);
    await Promise.all([expectBuiltDashboard(currentUrl), expectBuiltDashboard(branchUrl)]);
    expect(await createDashboardClient({ baseUrl: currentUrl }).environment()).toEqual({
      kind: "installed", profile: "staging", scenario: "everyday",
    });
    const today = searchPartitionDay(systemClock.now());
    const currentDay = await createDashboardClient({ baseUrl: currentUrl }).dashboardDay(today);
    const branchDay = await createDashboardClient({ baseUrl: branchUrl }).dashboardDay(today);
    expect(currentDay.queueSurfaces.length).toBeGreaterThan(0);
    expect(branchDay.queueSurfaces).toEqual([]);
    expect(git(source, "worktree", "list", "--porcelain")).not.toBe(worktrees);
    expect((await branch.stop()).code).toBe(0);
    expect(git(source, "worktree", "list", "--porcelain")).toBe(worktrees);
    await expectBuiltDashboard(currentUrl);
    expect((await current.stop()).code).toBe(0);
    expect(seededPaths(temporary)).toEqual([]);
  } finally {
    await Promise.all(running.map(launch => launch.stop()));
    rmSync(holding, { recursive: true, force: true });
  }
}, 190_000);
