/**
 * relay.cmd and npm run dashboard:prod start here, under plain Node (it imports only Node builtins, so Node runs it without tsx).
 * Its first action is the profile launcher bind, which this process holds for its whole life: a short-lived tsx child that receives
 * the bind builds and publishes the bundle as an immutable generation, and only then is that generation's launcher imported and run on the bind.
 * A start that loses the bind builds and launches nothing: it waits on the bind for the generation the owner names, then reopens the owner from it.
 */
import { fork } from "node:child_process";
import { readFileSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { join, relative, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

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
  /** Loads the launcher of a published generation folder; a test observes or replaces the import. */
  readonly load?: (generation: string) => Promise<BundledLauncher>;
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

export const GENERATION = /^[a-f0-9]{64}$/u;

/** The generation folder a bundle folder's `current` pointer names; undefined when none is published. */
export function publishedGeneration(outdir: string): string | undefined {
  try { const id = readFileSync(join(outdir, "current"), "utf8"); return GENERATION.test(id) ? join(outdir, id) : undefined; }
  catch { return undefined; }
}

/** Takes the profile bind first, then reads the published generation, so no build can prune it until the caller closes the bind; undefined while another process holds the bind. */
export async function holdPublishedGeneration(outdir: string, port = profileLauncherPort()): Promise<{ lock: Server; generation: string | undefined } | undefined> {
  const lock = await bind(port, socket => { socket.destroy(); });
  return lock === undefined ? undefined : { lock, generation: publishedGeneration(outdir) };
}

/** One build under the bind this process holds, in a child that exits when it is done; the name of the generation it published. */
function compile(lock: Server, lockPort: number, outdir: string, write: (message: string) => void): Promise<string> {
  const child = fork(join(ROOT, "scripts", "build", "backend.ts"), ["bound"], { cwd: ROOT, execArgv: ["--import", "tsx"], stdio: ["ignore", "inherit", "inherit", "ipc"] });
  let built: string | undefined;
  child.on("message", message => {
    if (typeof message === "object" && message !== null && "type" in message && message.type === "relay-built" && "generation" in message
      && typeof message.generation === "string" && GENERATION.test(message.generation)) built = message.generation;
  });
  child.send({ type: "relay-build-bound", lockPort, outdir }, lock);
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", code => {
      if (code !== 0 || built === undefined) { reject(new Error("relay-build-failed")); return; }
      write(`Relay built its backend into ${relative(ROOT, outdir)}.`);
      resolve(built);
    });
  });
}

/** One published generation's launcher, after its entry turns on the compile cache. */
async function generationLauncher(generation: string): Promise<BundledLauncher> {
  await import(pathToFileURL(join(generation, "relay.js")).href);
  return await import(pathToFileURL(join(generation, "app", "relay.js")).href) as BundledLauncher;
}

/** What the bind owner answers on its bind, before the generation's name, once the generation it runs is published. */
export const RELAY_PUBLISHED = "relay-published ";
// The bundled launcher's reopen answer when no live launcher owns the broker.
const RELAY_NOT_RUNNING = 3;

/** Asks whoever holds the bind and waits for its answer: the generation that owner published and runs; undefined when it went away or is no Relay start. */
function ownerGeneration(port: number, timeout: number): Promise<string | undefined> {
  return new Promise(resolve => {
    const socket = createConnection({ host: "127.0.0.1", port });
    let answer = "";
    socket.setEncoding("utf8");
    socket.setTimeout(timeout, () => { socket.destroy(); });
    socket.on("data", (chunk: string) => { answer = (answer + chunk).slice(0, 128); });
    socket.on("error", () => { socket.destroy(); });
    socket.on("close", () => {
      const generation = answer.startsWith(RELAY_PUBLISHED) && answer.endsWith("\n") ? answer.slice(RELAY_PUBLISHED.length, -1) : "";
      resolve(GENERATION.test(generation) ? generation : undefined);
    });
  });
}

export async function startRelayFromCheckout(args: readonly string[], options: RelayStartOptions = {}): Promise<number> {
  const outdir = options.outdir ?? join(ROOT, "dist", "backend");
  const lockPort = options.lockPort ?? profileLauncherPort();
  const write = options.write ?? (message => { process.stdout.write(`${message}\n`); });
  const writeError = options.writeError ?? (message => { process.stderr.write(`${message}\n`); });
  const { load: launcher = generationLauncher, ...launcherOptions } = options;
  if (args.length > 1 || args[0] !== undefined && !["start", "serve", "stop"].includes(args[0])) { writeError("Relay accepts no argument, start, serve or stop."); return 1; }
  // No launcher code is imported until the bind is held, here or by an owner that answers, and only from the generation that holder published.
  for (const deadline = Date.now() + OWNER_WAIT_MS; ;) {
    let publish: (generation: string | undefined) => void = () => undefined;
    const published = new Promise<string | undefined>(resolve => { publish = resolve; });
    const lock = await bind(lockPort, socket => {
      socket.on("error", () => { socket.destroy(); });
      void published.then(generation => { if (generation === undefined) socket.destroy(); else socket.end(`${RELAY_PUBLISHED}${generation}\n`, () => { socket.destroy(); }); });
    });
    if (lock !== undefined) {
      if (args[0] === "stop") { publish(undefined); lock.close(); writeError("Relay is not running."); return 1; }
      let generation: string;
      try { generation = await compile(lock, lockPort, outdir, write); }
      catch { publish(undefined); lock.close(); writeError(BUILD_FAILED); return 1; }
      const bundled = await launcher(join(outdir, generation));
      publish(generation);
      return await bundled.runRelayCommand(args, { ...launcherOptions, outdir: join(outdir, generation), bind: lock });
    }
    // A start that lost the bind never launches: it reopens or stops the owner from the generation the owner named, and comes back here when that owner is gone.
    const generation = await ownerGeneration(lockPort, Math.max(1, deadline - Date.now()));
    const bundled = generation === undefined ? undefined : await launcher(join(outdir, generation)).catch(() => undefined);
    if (bundled !== undefined) {
      if (args[0] === "stop") return await bundled.runRelayCommand(args, launcherOptions);
      const code = await bundled.runRelayCommand(["reopen"], launcherOptions);
      if (code !== RELAY_NOT_RUNNING) return code;
    }
    if (Date.now() >= deadline) { writeError("Relay is still starting or building. Try again when it is ready."); return 1; }
    await sleep(100);
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
  process.exitCode = await startRelayFromCheckout(process.argv.slice(2));
}
