/**
 * relay.cmd and npm run dashboard:prod start here, under plain Node (it imports only Node builtins, so Node runs it without tsx).
 * Its first action is the profile launcher bind, which this process holds for its whole life: a short-lived tsx child that receives
 * the bind builds and publishes the whole bundle, and only then is the bundled launcher imported and run on that bind.
 * A start that loses the bind builds nothing: it waits on the bind for the owner's publication, then reopens it.
 */
import { fork } from "node:child_process";
import { readFileSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { join, relative, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const ROOT = resolve(import.meta.dirname, "../..");
const OWNER_WAIT_MS = 120_000;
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
  runRelayCommand(args: readonly string[], options: RelayStartOptions & { bind?: Server }): Promise<number>;
}

/** This profile's launcher bind port, read as define-runtime-isolation.ts reads it; a test holds the two equal. */
export function profileLauncherPort(env: NodeJS.ProcessEnv = process.env): number {
  const { profiles } = JSON.parse(readFileSync(join(ROOT, "config", "runtime-isolation.json"), "utf8")) as { profiles: Record<string, { launcherLockPort: number }> };
  const profile = env.RELAY_RUNTIME_PROFILE ?? "production";
  if (!Object.hasOwn(profiles, profile)) throw new Error("relay-runtime-profile-invalid");
  return profiles[profile].launcherLockPort;
}

function bind(port: number, answer: (socket: Socket) => void): Promise<Server | undefined> {
  const server = createServer(answer);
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

/** What the bind owner answers on its bind once the bundle it runs is published. */
export const RELAY_PUBLISHED = "relay-published\n";

/** Asks whoever holds the bind and waits for its answer: true once that owner has published its bundle, false when it went away or is no Relay start. */
function ownerPublished(port: number, timeout: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = createConnection({ host: "127.0.0.1", port });
    let answer = "";
    socket.setEncoding("utf8");
    socket.setTimeout(timeout, () => { socket.destroy(); });
    socket.on("data", (chunk: string) => { answer = (answer + chunk).slice(0, RELAY_PUBLISHED.length + 1); });
    socket.on("error", () => { socket.destroy(); });
    socket.on("close", () => { resolve(answer === RELAY_PUBLISHED); });
  });
}

export async function startRelayFromCheckout(args: readonly string[], options: RelayStartOptions = {}): Promise<number> {
  const outdir = options.outdir ?? join(ROOT, "dist", "backend");
  const lockPort = options.lockPort ?? profileLauncherPort();
  const write = options.write ?? (message => { process.stdout.write(`${message}\n`); });
  const writeError = options.writeError ?? (message => { process.stderr.write(`${message}\n`); });
  const { load: launcher = sharedLauncher, ...launcherOptions } = options;
  if (args.length > 1 || args[0] !== undefined && !["start", "serve", "stop"].includes(args[0])) { writeError("Relay accepts no argument, start, serve or stop."); return 1; }
  // No launcher code is imported until the bind is held, here or by an owner that answers, and that holder has published the whole bundle.
  for (const deadline = Date.now() + OWNER_WAIT_MS; ;) {
    let publish: (published: boolean) => void = () => undefined;
    const published = new Promise<boolean>(resolve => { publish = resolve; });
    const lock = await bind(lockPort, socket => {
      socket.on("error", () => { socket.destroy(); });
      void published.then(done => { if (done) socket.end(RELAY_PUBLISHED, () => { socket.destroy(); }); else socket.destroy(); });
    });
    if (lock !== undefined) {
      if (args[0] === "stop") { publish(false); lock.close(); writeError("Relay is not running."); return 1; }
      try { await compile(lock, lockPort, outdir, write); }
      catch { publish(false); lock.close(); writeError(BUILD_FAILED); return 1; }
      const bundled = await launcher();
      publish(true);
      return await bundled.runRelayCommand(args, { ...launcherOptions, outdir, bind: lock });
    }
    if (await ownerPublished(lockPort, Math.max(1, deadline - Date.now()))) return await (await launcher()).runRelayCommand(args, { ...launcherOptions, outdir });
    if (Date.now() >= deadline) { writeError("Relay is still starting or building. Try again when it is ready."); return 1; }
    await sleep(100);
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
  process.exitCode = await startRelayFromCheckout(process.argv.slice(2));
}
