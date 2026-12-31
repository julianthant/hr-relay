import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { githubRelease } from "./github.js";
import { checkPersonLookupCanaryUnderReleaseLock } from "./lookup-canary.js";
import { productionRelease } from "./production.js";
import { runRelease } from "./release.js";
import { verifyToolingTree } from "./tooling-tree.js";

function runPromotionCommand(program: string, args: string[]): string {
  try { return execFileSync(program, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim(); }
  catch { throw new Error(`Release promotion command failed (${program}). Check the promotion and retry only after confirming its state.`); }
}

try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    "dry-run": { type: "boolean" },
    go: { type: "boolean" },
  } });
  const [number] = positionals;
  if (positionals.length !== 1 || !/^[1-9]\d*$/u.test(number) || (values.go && values["dry-run"])) {
    throw new Error("Usage: npm run release -- <staging PR number> [--dry-run | --go]");
  }
  const report = (message: string) => process.stdout.write(`${message}\n`);
  const gh = githubRelease(number, runPromotionCommand, report);
  const production = productionRelease(report);
  try {
    await runRelease(values.go !== true, {
      printPlan: () => {
        if (!values.go) report("Dry run. GitHub checks, tag discovery and tooling tree verification are read-only.");
        report([
          `1. Verify the required production checks and clean tooling tree for staging PR #${number}.`,
          "2. Verify the production session if running, wait for active runs to finish, quit the idle dashboard, wait for shutdown backup completion, and verify the new copy under the lifetime lock.",
          "3. Merge the checked staging head into main through GitHub and publish a dated release with generated notes.",
          "4. Open or reuse the main-to-staging sync PR.",
          "5. Fetch and verify the release tag, switch the production checkout, install dependencies, and build the dashboard.",
          "6. Reconfirm tooling against the published release tree, upgrade installed storage under the stopped release lock, and check the Person Lookup test subject before dashboard or Chromium startup.",
          "7. Start the production dashboard, verify its active production workspace, and run the local smoke probe.",
          "8. Confirm the same session and run one ordinary Person Lookup with zero write evidence.",
        ].join("\n"));
      },
      verifyPromotion: () => verifyToolingTree(gh.verifyPromotion()),
      stopIdleDashboard: () => production.stopIdleDashboard(),
      publish: () => gh.publish(),
      syncStaging: () => gh.syncStaging(),
      deployAndRestartDashboard: () => production.deployAndRestartDashboard(gh.target(), checkPersonLookupCanaryUnderReleaseLock, verifyToolingTree),
    });
  } finally {
    await production.close();
  }
} catch (error) {
  process.stderr.write(`Release stopped. ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
