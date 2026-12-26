import { tracingChannel } from "node:diagnostics_channel";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, onTestFailed, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { resolveCheckoutProfile } from "../../../scripts/dev/checkout-profile.js";
import { allocate, runNode } from "../../../scripts/dev/seeded.js";
import { dashboardProcesses, haltDashboard, headlessChildEnvironment, launch } from "../../../scripts/profiles/headless-copy-signin.js";
import { runProfileCopy } from "../../../scripts/profiles/profile-copy.js";
import { LAUNCHER_STOP_MS } from "../../../src/backend/app/bootstrap/stop-limit.js";
import { PENDING_IMPL_BINDINGS_PATH, readPendingImplBindings } from "../../../src/backend/app/registries/workflow-registry.js";
import { runtimeProfiles } from "../../../src/models/config/define-runtime-isolation.js";
import { acquireRuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { gitInCheckout, initGitCheckout } from "../../support/helpers/checkout-git.js";

const roots: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

function trackChildren() {
  const trace = tracingChannel<{ process: ReturnType<typeof launch>["child"] }>("child_process.spawn");
  const events: string[] = [];
  const paths = [...roots, process.cwd(), tmpdir(), realpathSync.native(tmpdir())];
  const record = ({ process: child }: { process: ReturnType<typeof launch>["child"] }) => {
    const id = String(child.pid);
    events.push(id + " spawned");
    child.once("disconnect", () => events.push(id + " disconnected"));
    child.once("exit", (code, signal) => events.push(id + " exited " + String(signal ?? code)));
    child.once("close", (code, signal) => events.push(id + " closed " + String(signal ?? code)));
    child.once("error", error => events.push(id + " " + error.message));
  };
  trace.subscribe({ end: record });
  onTestFinished(() => { trace.unsubscribe({ end: record }); });
  onTestFailed(() => {
    let text = events.join(", ");
    for (const root of paths) text = text.replaceAll(root, "<fixture>");
    process.stderr.write("Windows child events: " + text + "\n");
  });
  return (stage: string) => { events.push(stage); };
}

function workspace() {
  const home = mkdtempSync(join(tmpdir(), "relay-copy-home-"));
  roots.push(home);
  for (const key of Object.keys(process.env)) {
    if (/^(?:npm_config_|git_config_|git_dir$|git_work_tree$)/iu.test(key)) vi.stubEnv(key, undefined);
  }
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("GIT_CONFIG_GLOBAL", join(home, ".gitconfig"));
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_ALLOW_PROTOCOL", "file");
  vi.stubEnv("NPM_CONFIG_USERCONFIG", join(home, ".npmrc"));
  vi.stubEnv("NPM_CONFIG_GLOBALCONFIG", join(home, "global.npmrc"));
  vi.stubEnv("NPM_CONFIG_CACHE", join(home, "npm-cache"));
  vi.stubEnv("NPM_CONFIG_LOGS_DIR", join(home, "npm-logs"));
  vi.stubEnv("NPM_CONFIG_OFFLINE", "true");
  vi.stubEnv("NPM_CONFIG_AUDIT", "false");
  vi.stubEnv("NPM_CONFIG_UPDATE_NOTIFIER", "false");
  const repository = realpathSync.native(initGitCheckout("development"));
  roots.push(repository);
  const local = join(repository, "Données & 東京");
  mkdirSync(local);
  vi.stubEnv("LOCALAPPDATA", local);
  return { repository, local };
}

describe.skipIf(process.platform !== "win32")("Windows development copies", () => {
  it.each([undefined, "relative", "C:\\bad\\..\\other"])("refuses an invalid local folder %s before launch", local => {
    expect(() => headlessChildEnvironment({ LOCALAPPDATA: local }, undefined, "nonce")).toThrow();
  });

  it.each(["development", "staging"] as const)("creates and refreshes a detached %s checkout with npm", async profile => {
    const { repository, local } = workspace();
    const git = (args: readonly string[]) => gitInCheckout(repository, args);
    mkdirSync(join(repository, "scripts", "dev"), { recursive: true });
    writeFileSync(join(repository, "scripts", "dev", "checkout-profile.ts"), "export {};\n");
    writeFileSync(join(repository, "package.json"), JSON.stringify({ name: "synthetic", version: "1.0.0" }));
    writeFileSync(join(repository, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { "": { name: "synthetic", version: "1.0.0" } } }));
    writeFileSync(join(repository, ".gitignore"), "node_modules/\n");
    git(["add", "."]);
    git(["commit", "-m", "synthetic copy"]);
    git(["branch", "-M", profile]);
    git(["remote", "add", "origin", repository]);
    const copyPath = join(local, "Relay %PATH% & café");
    const targetWorkspace = join(local, runtimeProfiles[profile].namespace);
    const copy = () => runProfileCopy({
      profile, repository, copyPath, targetWorkspace, sourceWorkspace: join(local, "Relay"), acquire: () => acquireRuntimeLifetimeLock(0),
    });
    vi.stubEnv("Node_Options", "--require=missing-relay-preload");
    expect(await copy()).toContain(targetWorkspace);
    expect(await copy()).toContain(copyPath);
    expect(resolveCheckoutProfile(copyPath)).toEqual({ profile });
    expect(gitInCheckout(copyPath, ["branch", "--show-current"])).toBe("");
  });

  it("refuses another existing root and reads the registry through mixed separators", () => {
    const { repository, local } = workspace();
    expect(() => headlessChildEnvironment({ LOCALAPPDATA: repository }, undefined, "nonce")).toThrow("invalid-local-appdata");
    const path = join(local, PENDING_IMPL_BINDINGS_PATH);
    mkdirSync(dirname(path), { recursive: true });
    const bindings = { milestone: "1f", reason: "synthetic", tasks: [] };
    writeFileSync(path, JSON.stringify(bindings));
    expect(readPendingImplBindings(local + "/")).toEqual(bindings);
  });

  it("serves the signed-out seeded dashboard and releases all three ports on stop", async () => {
    const { local } = workspace();
    const stage = trackChildren();
    const store = join(local, "Échantillon");
    const bundle = join(local, "Aperçu");
    mkdirSync(store);
    mkdirSync(bundle);
    writeFileSync(join(bundle, "index.html"), "synthetic");
    const binding = await allocate(store);
    const controller = new AbortController();
    const env = headlessChildEnvironment(undefined, undefined, "a".repeat(64));
    const serving = runNode(["scripts/dev/seeded-serve.ts", bundle, JSON.stringify(binding), "development"],
      { ipc: true, cwd: process.cwd(), env, signal: controller.signal });
    try {
      await Promise.race([
        serving.then(() => { throw new Error("seeded dashboard exited before readiness"); }),
        vi.waitFor(async () => {
          const origin = `http://127.0.0.1:${binding.frontendPort}`;
          expect(await (await fetch(origin)).text()).toContain("synthetic");
          expect(await (await fetch(origin + "/api/v1/profile/state")).json()).toEqual({ state: "signed-out", signUpRequired: true });
        }, { timeout: 18000 }),
      ]);
    } finally {
      stage("stopping seeded dashboard");
      controller.abort();
      await serving;
      stage("checking released ports");
    }
    for (const port of [binding.backendPort, binding.frontendPort, binding.lockPort]) await (await acquireRuntimeLifetimeLock(port)).close();
    expect(existsSync(join(store, ".tracker"))).toBe(false);
    expect(existsSync(store + ".seeded-running")).toBe(false);
  });

  it("limits a headless backend that ignores disconnect to one stop deadline", async () => {
    const { local } = workspace();
    const stage = trackChildren();
    const processes = dashboardProcesses(local, { branch: undefined, ports: runtimeProfiles.development, workspace: local });
    mkdirSync(join(local, ".tracker", "control"), { recursive: true });
    mkdirSync(join(local, ".tracker", "data"));
    writeFileSync(join(local, ".tracker", "control", "installation.json"), "{}");
    const backend = launch(processes, ["-e", `
      process.on("disconnect", () => {});
      setInterval(() => {}, 1000);
      require("node:fs").writeFileSync("ready", "yes");
    `], true);
    try {
      await vi.waitFor(() => expect(existsSync(join(local, "ready"))).toBe(true), { timeout: 10000 });
      stage("backend ready");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const stopping = haltDashboard(processes);
      expect(haltDashboard(processes)).toBe(stopping);
      vi.advanceTimersByTime(LAUNCHER_STOP_MS);
      vi.useRealTimers();
      stage("stop deadline expired");
      expect(await stopping).toBe(false);
      expect(backend.child.exitCode ?? backend.child.signalCode).not.toBeNull();
      stage("checking forced backend exit");
      expect(await backend.closed).toBe(false);
      expect(existsSync(join(local, ".tracker", "data", "stop-incomplete"))).toBe(true);
    } finally {
      vi.useRealTimers();
      if (backend.child.exitCode === null && backend.child.signalCode === null) backend.child.kill("SIGKILL");
      await backend.closed;
    }
  });

  it("drains the headless backend and stops only the seeded preparation tree", async () => {
    const { local } = workspace();
    const stage = trackChildren();
    const processes = dashboardProcesses(local, { branch: undefined, ports: runtimeProfiles.development, workspace: join(local, "Relay-development") });
    const backend = launch(processes, ["-e", `
      process.on("disconnect", () => require("node:fs").writeFileSync("drained", process.env.LOCALAPPDATA));
      require("node:fs").writeFileSync("ready", "yes");
    `], true);
    const controller = new AbortController();
    const text = "Équipe & echo wrong > injected";
    const preparation = runNode(["--input-type=commonjs", "-e", `
      const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
      require("node:fs").writeFileSync("started", JSON.stringify([child.pid, process.argv[1], process.env.LOCALAPPDATA]));
    `, "--", text], { cwd: local, env: processes.env, signal: controller.signal });
    try {
      await vi.waitFor(() => expect(existsSync(join(local, "started")) && existsSync(join(local, "ready"))).toBe(true), { timeout: 10000 });
      const started = z.tuple([z.number().int().positive(), z.string(), z.string()]);
      const [pid, argument, folder] = started.parse(JSON.parse(readFileSync(join(local, "started"), "utf8")));
      expect(argument).toBe(text);
      expect(folder).toBe(local);
      expect(existsSync(join(local, "injected"))).toBe(false);
      expect(process.kill(pid, 0)).toBe(true);
      stage("stopping preparation");
      controller.abort();
      await preparation;
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/u));
      expect(backend.child.connected).toBe(true);
    } finally {
      controller.abort();
      stage("draining backend");
      expect(await haltDashboard(processes)).toBe(true);
      await Promise.all([preparation, backend.closed]);
    }
    expect(await backend.closed).toBe(true);
    expect(readFileSync(join(local, "drained"), "utf8")).toBe(local);
  });
});
