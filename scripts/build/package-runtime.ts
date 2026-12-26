import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { assertDashboardBuildCurrent } from "../../src/backend/app/composition/dashboard/build-identity.js";

export function copyTrackedRuntime(root: string, runtime: string, timeout?: number): void {
  const files = execFileSync("git", ["ls-files", "-z", "--", "src", "fast-duo/src", "fast-duo/*-manifest.json",
    "fast-duo/LICENSE", "fast-duo/THIRD_PARTY_NOTICES.md", "config/dashboard-workflow-sources.json", "config/test-data.json",
    "tests/support/fixtures/documents/synthetic-sample.pdf", "package.json", "package-lock.json", "tsconfig.json",
    "vite.dashboard.config.ts"], { cwd: root, encoding: "utf8", timeout });
  for (const file of files.split("\0").filter(Boolean)) {
    const source = join(root, file);
    const destination = join(runtime, file);
    if (realpathSync(source) !== source || !statSync(source).isFile()) throw new Error(`Unsafe package input: ${file}`);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(source, destination);
  }
  const distDir = join(runtime, "dist", "dashboard");
  cpSync(join(root, "dist", "dashboard"), distDir, { recursive: true });
  assertDashboardBuildCurrent({ repoRoot: runtime, distDir });
}
