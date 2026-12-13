import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { CopySigninError, parseCopySigninLaunch } from "../../../scripts/profiles/copy-signin-launch.js";
import { gitInCheckout } from "../../support/helpers/checkout-git.js";

let directory: string;

beforeEach(() => { directory = mkdtempSync(join(realpathSync(tmpdir()), "relay-copy-signin-launch-")); });

afterEach(() => { rmSync(directory, { recursive: true, force: true }); });

it("derives the copy sign-in profile and rejects an explicit mismatch", () => {
  gitInCheckout(directory, ["init", "-b", "development"]);
  expect(parseCopySigninLaunch([], directory).profile).toBe("development");
  expect(parseCopySigninLaunch(["development"], directory).profile).toBe("development");
  expect(() => parseCopySigninLaunch(["staging"], directory)).toThrow("copy-signin-profile-mismatch");
});

it("admits a named profile from a task branch checkout and refuses an unnamed one with a copy-signin code", () => {
  gitInCheckout(directory, ["init", "-b", "task/profiles/development-signin"]);
  expect(parseCopySigninLaunch(["development"], directory).profile).toBe("development");
  expect(parseCopySigninLaunch(["staging"], directory).profile).toBe("staging");
  expect(() => parseCopySigninLaunch([], directory)).toThrow(CopySigninError);
  expect(() => parseCopySigninLaunch([], directory)).toThrow(/^copy-signin-checkout-refused: Branch task\/profiles\/development-signin /u);
  expect(() => parseCopySigninLaunch(["production"], directory)).toThrow(/^Usage: /u);
});

it.each([
  { launch: "branch-selected", branch: "development", args: [] },
  { launch: "named Development", branch: "development", args: ["development"] },
  { launch: "named Staging", branch: "staging", args: ["staging"] },
  { launch: "fixture", branch: "development", args: ["development", "--fixture-workspace", "fixture"] },
  { launch: "owned backend", branch: "development", args: ["--owned-backend", "development"] },
])("admits $launch sign-in but refuses queued replay outside a disposable Development clone", ({ branch, args }) => {
  gitInCheckout(directory, ["init", "-b", branch]);
  expect(parseCopySigninLaunch(args, directory)).toMatchObject({ profile: branch, skipQueuedRestore: false });
  expect(() => parseCopySigninLaunch([...args, "--skip-queued-restore"], directory))
    .toThrow(/^copy-signin-disposable-replay-required$/u);
});
