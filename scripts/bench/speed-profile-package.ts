import { execFileSync } from "node:child_process";
import { existsSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { _electron, type ElectronApplication } from "playwright";
import { z } from "zod";
import { systemClock } from "../../src/rules/time/clock.js";
import { buildBackend } from "../build/backend.js";
import { currentGeneration } from "../build/output-lock.js";
import { benchServeEnvironment, openBenchmarkBrowser, type BenchBrowserSession } from "./clone-browser.js";
import { CHECKPOINT_FINISHER_ENTRY, CHECKPOINT_SERVE_ENTRY } from "./dashboard-checkpoint-serve.js";
import { speedPatch } from "./speed-profile-probes.js";

function instrumentShell(entry: string): string {
  const source = readFileSync("electron/main.ts", "utf8");
  const spawn = '[join(generation, "relay-backend.js")]';
  const marker = 'if (DashboardReadySchema.safeParse(message).success)';
  const update = 'app.isPackaged && process.platform === "darwin"';
  const load = "const loaded = window.loadURL(origin);";
  const exit = "if (code === 0 && signal === null && receipt !== undefined)";
  for (const anchor of [spawn, marker, update, load, exit]) {
    if (source.split(anchor).length !== 2) throw new Error("speed-profile-shell-seam-changed");
  }
  return source.replace(update, "false").replace(exit, `if (stopping && code === 0 && signal === null) { stopping = false; return; } ${exit}`)
    .replace(spawn, `[${JSON.stringify(entry)}, "--serve-clone",
    app.commandLine.getSwitchValue("speed-store"), app.commandLine.getSwitchValue("speed-probe")]`)
    .replace(load, "globalThis.speedShow = () => window.loadURL(origin); const loaded = app.commandLine.hasSwitch('speed-idle') ? Promise.resolve() : globalThis.speedShow();")
    .replace(marker, `if (message?.type === "hrauto-dashboard-ready" && Number.isInteger(message.port)) {
      globalThis.speedPort = message.port;
      globalThis.speedRequest = (type, request) => new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("speed-profile-package-request-timeout")), 30000);
        const receive = reply => {
          if (reply?.type !== type) return;
          clearTimeout(timeout);
          child.off("message", receive);
          resolve(reply);
        };
        child.on("message", receive);
        child.send(request);
      });
      globalThis.speedQuit = () => new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("speed-profile-package-quit-timeout")), 660000);
        child.once("exit", () => clearTimeout(timer));
        stopping = true;
        child.once("exit", code => code === 0 ? resolve(true) : reject(new Error("speed-profile-package-exit")));
        child.kill("SIGTERM");
      });
      message = { type: "hrauto-dashboard-ready" };
    }
    ${marker}`);
}

async function preparePackage(directory: string) {
  const app = join(directory, "Relay.app"), resources = join(app, "Contents/Resources");
  const arch = process.arch === "arm64" ? "mac-arm64" : "mac";
  cpSync(join("dist/mac-package", arch, "Relay.app"), app, { recursive: true, verbatimSymlinks: true });
  const runtime = join(resources, "relay"), workers = currentGeneration(join(runtime, "dist/backend"));
  if (workers === undefined) throw new Error("speed-profile-package-workers-missing");
  const output = join(runtime, "dist/dashboard-checkpoint");
  const generation = await buildBackend(output, {
    [CHECKPOINT_SERVE_ENTRY]: "scripts/bench/dashboard-checkpoint-serve.ts",
    [CHECKPOINT_FINISHER_ENTRY]: "scripts/bench/dashboard-checkpoint-finish.ts",
  }, speedPatch, workers, runtime);
  const shell = join(resources, "app");
  rmSync(join(resources, "app.asar"));
  mkdirSync(shell);
  writeFileSync(join(shell, "package.json"), JSON.stringify({ name: "relay", main: "main.mjs", type: "module" }));
  const entry = join(output, generation, CHECKPOINT_SERVE_ENTRY + ".js");
  await build({ bundle: true, platform: "node", format: "esm", target: "node24", external: ["electron"], outfile: join(shell, "main.mjs"),
    stdin: { contents: instrumentShell(entry), resolveDir: resolve("electron"), loader: "ts" } });
  execFileSync("codesign", ["--force", "--sign", "-", app], { stdio: "inherit" });
  return join(app, "Contents/MacOS/Relay");
}

export async function withSpeedPackage<T>(use: (executable: string, retain: () => void) => Promise<T>) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "relay-speed-app-"));
  let retained = false;
  try { return await use(await preparePackage(directory), () => { retained = true; }); }
  finally {
    if (!retained) rmSync(directory, { recursive: true, force: true });
    else process.stderr.write(`Speed package retained for closure verification at ${directory}\n`);
  }
}

async function request(app: ElectronApplication, name: string, args: unknown[]) {
  return app.evaluate(async (_electron, input) => {
    const action: unknown = Reflect.get(globalThis, input.name);
    if (typeof action !== "function") throw new Error("speed-profile-package-control-missing");
    const reply: unknown = await Reflect.apply(action, globalThis, input.args);
    return reply;
  }, { name, args });
}

type BrowserInput = Parameters<typeof import("./clone-browser.js").withBenchBrowser>[0];

export async function withPackagedBrowser<T>(input: BrowserInput, use: (session: BenchBrowserSession) => Promise<T>) {
  const { workspace, signal, profileId, seeded, probeSocket, speed, serveEntry } = input;
  if (!probeSocket || !speed || !serveEntry) throw new Error("speed-profile-package-input-missing");
  const env = Object.fromEntries(Object.entries(benchServeEnvironment(workspace, seeded !== undefined))
    .filter((entry): entry is [string, string] => entry[1] !== undefined));
  const app = await _electron.launch({ executablePath: serveEntry, env, timeout: 120_000,
    args: [`--user-data-dir=${join(probeSocket, "electron")}`, `--speed-store=${workspace}`, `--speed-probe=${probeSocket}`, "--use-mock-keychain",
      ...(existsSync(join(probeSocket, "idle-mode")) ? ["--speed-idle"] : [])] })
    .catch((error: unknown) => { input.retainClone(); throw error; });
  try {
    const page = await app.firstWindow();
    const idle = existsSync(join(probeSocket, "idle-mode"));
    if (idle) {
      await app.evaluate(async () => {
        for (let i = 0; i < 6600; i++) {
          if (Reflect.has(globalThis, "speedShow")) return;
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        throw new Error("speed-profile-package-ready-timeout");
      });
    }
    await speed.connectedToProbe((type, message) => request(app, "speedRequest", [type, message]), signal);
    if (idle) await request(app, "speedShow", []);
    await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\//u, { timeout: 660_000 });
    const port = z.int().positive().parse(await app.evaluate(() => Reflect.get(globalThis, "speedPort") as unknown));
    const origin = `http://127.0.0.1:${String(port)}`;
    if (new URL(page.url()).origin !== origin) throw new Error("speed-profile-package-origin-mismatch");
    await page.getByRole("button", { name: "Log in", exact: true }).waitFor();
    speed.visible(systemClock.nowMs());
    const session = await openBenchmarkBrowser({ workspace, origin, profileId, signal, seeded, existing: page.context() },
      () => { throw new Error("speed-profile-package-browser-refused"); });
    return await use(session);
  } finally {
    await closePackagedBrowser(app, input.retainClone);
  }
}

async function closePackagedBrowser(app: ElectronApplication, retain: () => void) {
  try {
    try { await request(app, "speedQuit", []); }
    finally { await app.close(); }
  } catch (error) { retain(); throw error; }
}
