/**
 * relay.cmd and npm run dashboard:prod start here, under plain Node (it imports only Node builtins, so Node runs it without tsx).
 * Its first action is the profile launcher bind, which this process holds for its whole life: it compiles the backend in a
 * short-lived tsx child that receives the bind, then runs the bundled launcher on it. A start that loses the bind builds nothing.
 */
import { fork } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { join, relative, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const ROOT = resolve(import.meta.dirname, "../..");
const LOSER_WAIT_MS = 120_000;
const BUILD_FAILED = "Relay could not build its backend. Run npm run build:backend and retain the error.";

/** The options the bundled launcher takes that a start passes through; tests point them at their own bind, folders and backend. */
export interface RelayStartOptions {
  readonly lockPort?: number;
  readonly directory?: string;
  readonly outdir?: string;
  readonly backendArguments?: readonly string[];
  readonly openWindow?: (directory: string) => Promise<void>;
  readonly write?: (message: string) => void;
  readonly writeError?: (message: string) => void;
  /** Loads the launcher a test built into its own outdir; the shared bundle's by default. */
  readonly load?: () => Promise<BundledLauncher>;
}

export interface BundledLauncher {
  runRelayCommand(args: readonly string[], options: RelayStartOptions & { bind?: Server; prepare?: (bind: Server) => Promise<void> }): Promise<number>;
  buildUnderBind(build: () => Promise<void>): Promise<void>;
}

/** This profile's launcher bind port, read as define-runtime-isolation.ts reads it; a test holds the two equal. */
export function profileLauncherPort(env: NodeJS.ProcessEnv = process.env): number {
  const { profiles } = JSON.parse(readFileSync(join(ROOT, "config", "runtime-isolation.json"), "utf8")) as { profiles: Record<string, { launcherLockPort: number }> };
  const profile = env.RELAY_RUNTIME_PROFILE ?? "production";
  if (!Object.hasOwn(profiles, profile)) throw new Error("relay-runtime-profile-invalid");
  return profiles[profile].launcherLockPort;
}

function bind(port: number): Promise<Server | undefined> {
  const server = createServer(socket => { socket.destroy(); });
  return new Promise((resolve, reject) => {
    server.once("error", error => { if ("code" in error && error.code === "EADDRINUSE") resolve(undefined); else reject(error); });
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => { resolve(server); });
  });
}

/** One build under the bind this process holds, in a child that exits when it is done. */
function compile(lock: Server, lockPort: number, outdir: string, write: (message: string) => void): Promise<void> {
  const child = fork(join(ROOT, "scripts", "build", "backend.ts"), ["bound"], { cwd: ROOT, execArgv: ["--import", "tsx"], stdio: ["ignore", "inherit", "inherit", "ipc"] });
  let built = false;
  child.on("message", message => { if (typeof message === "object" && message !== null && "type" in message && message.type === "relay-built") built = true; });
  child.send({ type: "relay-build-bound", lockPort, outdir }, lock);
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", code => {
      if (code !== 0 || !built) { reject(new Error("relay-build-failed")); return; }
      write(`Relay built its backend into ${relative(ROOT, outdir)}.`);
      resolve();
    });
  });
}

const BUNDLE_ENTRY = "../../dist/backend/relay.js";
const BUNDLED_LAUNCHER = "../../dist/backend/app/relay.js";

/** The shared bundle's launcher, after its entry turns on the compile cache. */
async function sharedLauncher(): Promise<BundledLauncher> {
  await import(BUNDLE_ENTRY);
  return await import(BUNDLED_LAUNCHER) as BundledLauncher;
}

export async function startRelayFromCheckout(args: readonly string[], options: RelayStartOptions = {}): Promise<number> {
  const outdir = options.outdir ?? join(ROOT, "dist", "backend");
  const lockPort = options.lockPort ?? profileLauncherPort();
  const write = options.write ?? (message => { process.stdout.write(`${message}\n`); });
  const writeError = options.writeError ?? (message => { process.stderr.write(`${message}\n`); });
  const bundle = join(outdir, "app", "relay.js");
  const { load: launcher = sharedLauncher, ...launcherOptions } = options;
  if (args.length > 1 || args[0] !== undefined && !["start", "serve", "stop"].includes(args[0])) { writeError("Relay accepts no argument, start, serve or stop."); return 1; }
  if (args[0] !== "stop") {
    const lock = await bind(lockPort);
    if (lock !== undefined) {
      const cold = !existsSync(bundle);
      if (cold) {
        try { await compile(lock, lockPort, outdir, write); }
        catch { lock.close(); writeError(BUILD_FAILED); return 1; }
      }
      const bundled = await launcher();
      return await bundled.runRelayCommand(args, { ...launcherOptions, outdir, bind: lock,
        ...cold ? {} : { prepare: held => bundled.buildUnderBind(() => compile(held, lockPort, outdir, write)) } });
    }
    // The bind owner may still be building the first bundle; this start only reopens it.
    const deadline = Date.now() + LOSER_WAIT_MS;
    while (!existsSync(bundle) && Date.now() < deadline) await sleep(200);
  }
  if (!existsSync(bundle)) { writeError("Relay is not built yet. Start it first."); return 1; }
  return await (await launcher()).runRelayCommand(args, { ...launcherOptions, outdir });
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
  process.exitCode = await startRelayFromCheckout(process.argv.slice(2));
}
