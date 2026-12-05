import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it } from "vitest";
import { assertDashboardBuildCurrent, computeDashboardBuildInputDigest, dashboardBuildState, writeDashboardBuildIdentity } from "../../../../../src/backend/app/composition/dashboard/build-identity.js";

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
