import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workerBootstrapEnvironment } from "../../../src/models/config/secrets.js";

export function gitInCheckout(checkout: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", checkout, ...args], {
    encoding: "utf8", env: workerBootstrapEnvironment(), stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function initGitCheckout(branch: string): string {
  const checkout = realpathSync(mkdtempSync(join(tmpdir(), "relay-checkout-")));
  const git = (args: readonly string[]) => gitInCheckout(checkout, args);
  git(["init", "-b", branch]);
  git(["config", "user.email", "dev@example.test"]);
  git(["config", "user.name", "Relay"]);
  git(["config", "commit.gpgsign", "false"]);
  git(["commit", "--allow-empty", "-m", "init"]);
  return checkout;
}
