import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { it } from "vitest";
import { assertDashboardBuildCurrent, computeDashboardBuildInputDigest, dashboardBuildState, readDashboardBuildStamp, writeDashboardBuildIdentity } from "../../../../../src/backend/app/composition/dashboard/build-identity.js";

it("keeps test fixtures out of the dashboard digest and detects changed dashboard inputs", () => {
  const root = mkdtempSync(join(tmpdir(), "relay-dashboard-inputs-"));
  try {
    const fixture = "tests/support/fixtures/example.ts";
    for (const name of ["src/entry.ts", "config/dashboard-workflow-sources.json", "vite.dashboard.config.ts", "tsconfig.json", "package.json", "package-lock.json", fixture]) {
      const path = join(root, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "initial input");
    }
    const distDir = join(root, "dist", "dashboard");
    mkdirSync(distDir, { recursive: true });
    writeFileSync(join(distDir, "index.html"), "<title>Dashboard</title>");
    const productionDigest = computeDashboardBuildInputDigest(root);
    writeDashboardBuildIdentity({ repoRoot: root, distDir });
    assert.equal(dashboardBuildState({ repoRoot: root, distDir }).state, "current");

    writeFileSync(join(root, fixture), "changed control fixture");
    assert.equal(computeDashboardBuildInputDigest(root), productionDigest);
    assert.equal(dashboardBuildState({ repoRoot: root, distDir }).state, "current");

    writeFileSync(join(root, "src/entry.ts"), "changed dashboard input");
    assert.notEqual(computeDashboardBuildInputDigest(root), productionDigest);
    assert.deepEqual(dashboardBuildState({ repoRoot: root, distDir }), { state: "stale", reason: "bundle inputs changed after build" });
    assert.throws(() => assertDashboardBuildCurrent({ repoRoot: root, distDir }), /bundle inputs changed after build/u);

    writeDashboardBuildIdentity({ repoRoot: root, distDir });
    assert.equal(assertDashboardBuildCurrent({ repoRoot: root, distDir }).inputDigest, computeDashboardBuildInputDigest(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("stamps the checkout's branch and short commit, the forwarded ref on a detached checkout, and nothing outside git", () => {
  const root = mkdtempSync(join(tmpdir(), "relay-dashboard-stamp-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd: root, encoding: "utf8" }).trim();
  try {
    assert.deepEqual(readDashboardBuildStamp(root, undefined), {});
    git("init", "--quiet", "--initial-branch=task/shape/authority-open-options");
    git("commit", "--quiet", "--allow-empty", "-m", "fixture");
    const commit = git("rev-parse", "--short", "HEAD");
    assert.deepEqual(readDashboardBuildStamp(root, undefined), { branch: "task/shape/authority-open-options", commit });
    assert.deepEqual(readDashboardBuildStamp(root, "smoke"), { branch: "smoke", commit });
    git("checkout", "--quiet", "--detach");
    assert.deepEqual(readDashboardBuildStamp(root, undefined), { commit });
    assert.deepEqual(readDashboardBuildStamp(root, "origin/review"), { branch: "origin/review", commit });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("verifies one dashboard bundle once per process and verifies again when its identity file is rewritten", () => {
  const root = mkdtempSync(join(tmpdir(), "relay-dashboard-verified-"));
  try {
    for (const name of ["src/entry.ts", "config/dashboard-workflow-sources.json", "vite.dashboard.config.ts", "tsconfig.json", "package.json", "package-lock.json"]) {
      const path = join(root, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "initial input");
    }
    const distDir = join(root, "dist", "dashboard");
    mkdirSync(distDir, { recursive: true });
    writeFileSync(join(distDir, "index.html"), "<title>Dashboard</title>");
    const written = writeDashboardBuildIdentity({ repoRoot: root, distDir });
    assert.deepEqual(assertDashboardBuildCurrent({ repoRoot: root, distDir }), written);

    writeFileSync(join(root, "src/entry.ts"), "changed after the start verified the bundle");
    assert.deepEqual(assertDashboardBuildCurrent({ repoRoot: root, distDir }), written);

    writeDashboardBuildIdentity({ repoRoot: root, distDir });
    writeFileSync(join(root, "src/entry.ts"), "changed after the rebuild");
    assert.throws(() => assertDashboardBuildCurrent({ repoRoot: root, distDir }), /bundle inputs changed after build/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
