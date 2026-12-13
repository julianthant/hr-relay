import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { productionRelease } from "../../../scripts/release/production.js";

vi.mock("node:os", async importOriginal => ({
  ...await importOriginal<typeof import("node:os")>(), homedir: vi.fn(),
}));

it.each(["missing", "non-repository", "wrong origin"])("refuses a %s production worktree", async scenario => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "relay-release-"));
  const checkout = join(home, "Projects", "hr-relay-production");
  try {
    if (scenario !== "missing") mkdirSync(checkout, { recursive: true });
    if (scenario === "wrong origin") {
      execFileSync("git", ["-C", checkout, "init", "-q"]);
      execFileSync("git", ["-C", checkout, "remote", "add", "origin", home]);
    }
    vi.stubGlobal("process", Object.create(process, { platform: { value: "darwin" } }));
    vi.mocked(homedir).mockReturnValue(home);
    await expect(productionRelease(vi.fn()).stopIdleDashboard()).rejects.toMatchObject({
      name: "ProductionCheckoutError", message: `Missing or invalid HR Relay production worktree at ${checkout}.`,
    });
  } finally {
    vi.unstubAllGlobals();
    rmSync(home, { recursive: true, force: true });
  }
});
