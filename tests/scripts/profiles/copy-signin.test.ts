import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Browser } from "playwright";
import { assertCopySigninFixture, assertCopySigninTarget, bindCopySigninBrowser, copySigninLaunchOptions, driveCopySignin,
  useCopySigninFixture, formatCopyDuoScreens, parseCopySigninLaunch } from "../../../scripts/profiles/copy-signin.js";
import * as registry from "../../../src/backend/app/config/branch-registry.js";
import { CopySigninError, readCopySigninCredentials } from "../../../scripts/profiles/copy-signin-credentials.js";
import { runDevDashboard } from "../../../scripts/dev/dashboard.js";
import { copySigninFixtureBrowser } from "../../../src/backend/runtime/browser/onboarding-duo-provider.js";
import { osCredentialSecretStore, selectedCredentialSecretStore } from "../../../src/backend/storage/configuration/credential-key-custody.js";
import { applicationDataWorkspace } from "../../../src/backend/app/config/runtime-isolation.js";
import { privateProfileRoutes } from "../../../scripts/profiles/private-profile-routes.js";
import { gitInCheckout } from "../../support/helpers/checkout-git.js";
import { runtimeProfiles } from "../../../src/models/config/define-runtime-isolation.js";

const credentials = {
  RELAY_EMAIL: "synthetic-copy@example.test",
  RELAY_PASSWORD: "relay # sentinel",
  UCPATH_USERNAME: "fixturecopysigninalias@ucsd.edu",
  UCPATH_PASSWORD: "ucpath-password-sentinel",
};
const envBody = Object.entries(credentials).map(([name, value]) => `${name}="${value}"`).join("\n");
let directory: string, envFile: string;

beforeEach(() => {
  directory = mkdtempSync(join(realpathSync(tmpdir()), "relay-copy-signin-"));
  envFile = join(directory, "operator-signin.env");
  writeFileSync(envFile, envBody, { mode: 0o600 });
});

afterEach(() => { rmSync(directory, { recursive: true, force: true }); });

it("follows the window when the copy is visible and keeps the headless launch at its fixed size", () => {
  const shared = {
    channel: "chromium", acceptDownloads: false,
    args: ["--no-proxy-server", "--disable-features=PasswordManagerOnboarding,PasswordImport,PasswordManagerEnabled"],
  };
  expect(copySigninLaunchOptions(false)).toEqual({ ...shared, headless: false, viewport: null });
  expect(copySigninLaunchOptions(true)).toEqual({ ...shared, headless: true });
});

it("prints one line per Duo capture with only the screen and frame allowlist names", () => {
  expect(formatCopyDuoScreens([{ stage: "gate", screen: "other-options", frames: ["duo", "not-allowlisted"] },
    { stage: "push-options", screen: "push-options", frames: ["duo"], framesTruncated: true },
    { stage: "after-push", screen: "capture-timeout", frames: [] }])).toBe("duo gate: other-options (frames: duo, not-allowlisted)\n"
    + "duo push-options: push-options (frames: duo, truncated)\nduo after-push: capture-timeout (frames: none)\n");
});

it("reads the four values from the private env file without changing quoted values", () => {
  expect(readCopySigninCredentials(envFile)).toEqual(credentials);
});

it.each([0o400, 0o640, 0o700])("refuses a sign-in file with mode %i", mode => {
  chmodSync(envFile, mode);
  expect(() => readCopySigninCredentials(envFile)).toThrow("copy-signin-env-unavailable");
});

it("reports a malformed env file without including its contents", () => {
  writeFileSync(envFile, `RELAY_PASSWORD="${credentials.RELAY_PASSWORD}"\n`);
  expect(() => readCopySigninCredentials(envFile)).toThrow(/^copy-signin-env-invalid$/u);
});

it("refuses production ports or roots, including the production launcher profile", () => {
  const workspace = applicationDataWorkspace(undefined, "development");
  expect(() => assertCopySigninTarget("development", workspace, runtimeProfiles.production)).toThrow("copy-signin-target-refused");
  expect(() => assertCopySigninTarget("development", applicationDataWorkspace(undefined, "production"), runtimeProfiles.development))
    .toThrow("copy-signin-target-refused");
  expect(() => runDevDashboard({ profile: "production", copySignin: { backendEntry: "", ready: () => undefined, phone: () => undefined } }))
    .toThrow("copy-signin-profile-refused");
});

it("derives the copy sign-in profile and rejects an explicit mismatch", () => {
  gitInCheckout(directory, ["init", "-b", "development"]);
  expect(parseCopySigninLaunch([], directory).profile).toBe("development");
  expect(parseCopySigninLaunch(["development"], directory).profile).toBe("development");
  expect(() => parseCopySigninLaunch(["staging"], directory)).toThrow("copy-signin-profile-mismatch");
});

it("allows a named installed copy only until the task branch owns a registered copy", () => {
  const branch = "task/profiles/development-signin";
  gitInCheckout(directory, ["init", "-b", branch]);
  const lookup = vi.spyOn(registry, "findBranch").mockReturnValue(undefined);
  try {
    expect(parseCopySigninLaunch(["development"], directory)).toMatchObject({ profile: "development", branch: undefined });
    expect(parseCopySigninLaunch(["staging"], directory).profile).toBe("staging");
    expect(() => parseCopySigninLaunch([], directory)).toThrow(CopySigninError);
    expect(() => parseCopySigninLaunch([], directory)).toThrow(/^copy-signin-checkout-refused: Branch task\/profiles\/development-signin /u);
    expect(() => parseCopySigninLaunch(["production"], directory)).toThrow(/^Usage: /u);
    const binding = { branch, folder: "branch-task-profiles-development-signin", profile: "development" as const,
      backendPort: 18000, lockPort: 18001, launcherLockPort: 18002, frontendPort: 18003 };
    const registered = { id: "10000000-0000-4000-8000-000000000001", binding, workspace: directory };
    lookup.mockReturnValue(registered);
    expect(parseCopySigninLaunch([], directory).branch).toEqual(registered);
    expect(parseCopySigninLaunch([branch], directory).branch).toEqual(registered);
    expect(() => parseCopySigninLaunch(["development"], directory)).toThrow("copy-signin-profile-mismatch");
    expect(() => parseCopySigninLaunch(["staging"], directory)).toThrow("copy-signin-profile-mismatch");
    lookup.mockImplementation(() => { throw new registry.BranchProfileRefusedError("branch removing"); });
    expect(() => parseCopySigninLaunch(["development"], directory)).toThrow("copy-signin-checkout-refused: branch removing");
  } finally { lookup.mockRestore(); }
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

it("refuses a fixture under any live profile root even when the temporary root resolves there", () => {
  const production = join(directory, "Library", "Application Support", "Relay");
  const temporary = join(production, "tmp"), inside = join(temporary, "fixture", "Relay-development"), outside = join(directory, "fixture", "Relay-development");
  for (const path of [inside, outside]) mkdirSync(path, { recursive: true });
  expect(() => assertCopySigninFixture("development", inside, temporary, [production])).toThrow("copy-signin-target-refused");
  expect(() => assertCopySigninFixture("development", inside, temporary, [inside])).toThrow("copy-signin-target-refused");
  expect(() => assertCopySigninFixture("development", outside, directory, [production])).not.toThrow();
  expect(() => assertCopySigninFixture("staging", outside, directory, [production])).toThrow("copy-signin-target-refused");
});

it("refuses a fixture reached through a case alias of a live profile root that holds the temporary root", () => {
  const live = join(directory, "Live"), alias = join(directory, "live"), fixture = join(alias, "tmp", "fixture", "Relay-development");
  mkdirSync(join(live, "tmp", "fixture", "Relay-development"), { recursive: true });
  expect(() => assertCopySigninFixture("development", fixture, join(alias, "tmp"), [live])).toThrow("copy-signin-target-refused");
});

it("keeps the OS keychain and the real Duo provider unless a fixture workspace is bound", () => {
  expect(selectedCredentialSecretStore()).toBe(osCredentialSecretStore);
  expect(copySigninFixtureBrowser()).toBeUndefined();
  const workspace = join(directory, "Relay-development");
  mkdirSync(workspace);
  expect(() => useCopySigninFixture("development", workspace)).toThrow("copy-signin-target-refused");
  expect(selectedCredentialSecretStore()).toBe(osCredentialSecretStore);
  expect(copySigninFixtureBrowser()).toBeUndefined();
  expect(readdirSync(workspace)).toEqual([]);
});

it("refuses copy onboarding in the production bootstrap before acquiring a lifetime lock", async () => {
  const { runSecureEnvironmentBootstrap } = await import("../../../src/backend/app/bootstrap/secure-env-bootstrap.js");
  const acquireLifetimeLock = vi.fn(() => { throw new Error("production lock touched"); });
  await expect(runSecureEnvironmentBootstrap(["cli", "dashboard"], { acquireLifetimeLock, copySignin: {
    profile: "development",
    credentials() { throw new Error("credentials read before admission"); },
    phone() { throw new Error("approval before admission"); },
  } })).rejects.toThrow("copy-signin-profile-refused");
  expect(acquireLifetimeLock).not.toHaveBeenCalled();
});

const active = { state: "active", profileId: "10000000-0000-4000-8000-000000000001", duoState: "ready", epoch: 1 };
const activeResponse = () => Response.json(active, { headers: { "x-relay-session": "synthetic-session", "x-relay-resume": "synthetic-resume" } });

it("resumes a verified dashboard session without reading credentials or posting sign-in", async () => {
  const routes: string[] = [];
  const dashboard = privateProfileRoutes({
    baseUrl: "http://127.0.0.1:3940",
    fetchImpl: async url => {
      const path = new URL(String(url)).pathname;
      routes.push(path);
      return path.endsWith("/state") ? Response.json({ state: "signed-out", resumable: true }) : activeResponse();
    },
  });
  const read = vi.fn(() => { throw new Error("credentials read during resume"); });
  await expect(driveCopySignin("development", dashboard, read)).resolves.toBe("resumed");
  expect(read).not.toHaveBeenCalled();
  expect(routes).toEqual(["/api/v1/profile/state", "/api/v1/profile/resume"]);
});

it("opens a new copy's Duo setup and only finishes after the dashboard reports both receipts", async () => {
  const operationId = "10000000-0000-4000-8000-000000000002";
  const receipt = { ceremonyObserved: true, portalAccepted: true, operatorConfirmed: false, exactCredentialRequestObserved: false };
  const idle = { state: "idle", ...receipt, ceremonyObserved: false, portalAccepted: false };
  const complete = { state: "complete", ...receipt };
  const draft = { state: "onboarding", operationId, profileId: active.profileId, browser: { state: "open", generation: 1 } };
  const calls: { path: string; body: unknown; session: string | null }[] = [];
  const dashboard = privateProfileRoutes({
    baseUrl: "http://127.0.0.1:3940",
    fetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      calls.push({ path, body: init?.body, session: new Headers(init?.headers).get("x-relay-session") });
      if (path.endsWith("/state")) return Response.json({ state: "signed-out", signUpRequired: true });
      if (path.endsWith("/sign-up")) return Response.json({ ...draft, step: "duo", methods: { key: idle } },
        { headers: { "x-relay-session": "synthetic-draft" } });
      if (path.endsWith("/portal")) return Response.json({ ...draft, step: "ready", methods: { key: complete } });
      return activeResponse();
    },
  });
  await expect(driveCopySignin("development", dashboard, () => readCopySigninCredentials(envFile))).resolves.toBe("signed in");
  expect(calls).toEqual([
    { path: "/api/v1/profile/state", body: undefined, session: null },
    { path: "/api/v1/profile/sign-up", body: JSON.stringify({
      email: credentials.RELAY_EMAIL, password: credentials.RELAY_PASSWORD, firstName: "Development", lastName: "Operator",
      ucpathUsername: credentials.UCPATH_USERNAME, ucpathPassword: credentials.UCPATH_PASSWORD,
    }), session: null },
    { path: "/api/v1/profile/onboarding/duo/portal", body: JSON.stringify({ operationId }), session: "synthetic-draft" },
    { path: "/api/v1/profile/onboarding/complete", body: JSON.stringify({ operationId }), session: "synthetic-draft" },
  ]);
});

it.each([false, true])("keeps echoed credentials out of output and files (signup=%s)", async signUpRequired => {
  const post = vi.fn();
  const dashboard = privateProfileRoutes({
    baseUrl: "http://127.0.0.1:3940",
    fetchImpl: async (url, init) => {
      if (new URL(String(url)).pathname.endsWith("/state")) return Response.json({ state: "signed-out", signUpRequired });
      post(init?.body);
      throw new Error(Object.values(credentials).join(" "));
    },
  });
  const stdout = vi.spyOn(process.stdout, "write"), stderr = vi.spyOn(process.stderr, "write");
  try {
    await expect(driveCopySignin("development", dashboard, () => readCopySigninCredentials(envFile)))
      .rejects.toThrow(/^copy-signin-dashboard-failed$/u);
    expect(post.mock.calls).toEqual([[JSON.stringify({ email: credentials.RELAY_EMAIL, password: credentials.RELAY_PASSWORD,
      ...(signUpRequired ? { firstName: "Development", lastName: "Operator",
        ucpathUsername: credentials.UCPATH_USERNAME, ucpathPassword: credentials.UCPATH_PASSWORD } : {}) })]]);
    const output = [...stdout.mock.calls, ...stderr.mock.calls].map(([chunk]) => String(chunk)).join("\n");
    for (const value of Object.values(credentials)) expect(output).not.toContain(value);
    expect(readdirSync(directory)).toEqual(["operator-signin.env"]);
  } finally { stdout.mockRestore(); stderr.mockRestore(); }
});

it("refuses a context without a browser and unbinds a non-loopback endpoint before refusing", async () => {
  const stdout = vi.spyOn(process.stdout, "write");
  try {
    await expect(bindCopySigninBrowser({ browser: () => null }, "development")).rejects.toThrow("copy-signin-bind-failed");
    const bind = vi.fn<Browser["bind"]>(async () => ({ endpoint: "ws://0.0.0.0:9/guid" }));
    const unbind = vi.fn<Browser["unbind"]>(async () => undefined);
    await expect(bindCopySigninBrowser({ browser: () => ({ bind, unbind }) }, "staging")).rejects.toThrow("copy-signin-bind-failed");
    expect(bind).toHaveBeenCalledWith("relay-staging", { host: "127.0.0.1", port: 0 });
    expect(unbind).toHaveBeenCalledOnce();
    expect(stdout).not.toHaveBeenCalled();
  } finally { stdout.mockRestore(); }
});
