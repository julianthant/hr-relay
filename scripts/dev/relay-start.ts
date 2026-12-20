import { execFileSync, fork } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const ROOT = resolve(import.meta.dirname, "../..");
const OWNER_WAIT_MS = 120_000;
const BUILD_FAILED = "Relay could not build its backend. Run npm run build:backend and retain the error.";

export interface RelayStartOptions {
  readonly lockPort?: number;
  readonly directory?: string;
  readonly outdir?: string;
  readonly backendArguments?: readonly string[];
  readonly openWindow?: (directory: string) => Promise<void>;
  readonly write?: (message: string) => void;
  readonly writeError?: (message: string) => void;
  readonly load?: (generation: string) => Promise<BundledLauncher>;
}

export interface BundledLauncher {
  runRelayCommand(args: readonly string[], options: RelayStartOptions & { bind?: Server }): Promise<number>;
}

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

export function backendBundle(checkout: string, outdir = join(checkout, "dist", "backend")) {
  return { outdir, entry: (generation: string) => join(outdir, generation, "relay-backend.js") };
}

export function publishedGeneration(outdir: string): string | undefined {
  try { const id = readFileSync(join(outdir, "current"), "utf8").split("\n")[0] ?? ""; return GENERATION.test(id) ? join(outdir, id) : undefined; }
  catch { return undefined; }
}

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

async function generationLauncher(generation: string): Promise<BundledLauncher> {
  await import(pathToFileURL(join(generation, "relay.js")).href);
  return await import(pathToFileURL(join(generation, "app", "relay.js")).href) as BundledLauncher;
}

export const RELAY_PUBLISHED = "relay-published ";
const RELAY_NOT_RUNNING = 3;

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

function startOptions(options: RelayStartOptions) {
  const { outdir, entry } = backendBundle(ROOT, options.outdir);
  const lockPort = options.lockPort ?? profileLauncherPort();
  const write = options.write ?? (message => { process.stdout.write(`${message}\n`); });
  const writeError = options.writeError ?? (message => { process.stderr.write(`${message}\n`); });
  const { load: launcher = generationLauncher, ...launcherOptions } = options;
  return { outdir, entry, lockPort, write, writeError, launcher, launcherOptions };
}

export async function startRelayFromCheckout(args: readonly string[], options: RelayStartOptions = {}): Promise<number> {
  const start = startOptions(options);
  const { outdir, lockPort, writeError, launcher, launcherOptions } = start;
  if (args.length > 1 || args[0] !== undefined && !["start", "serve", "stop"].includes(args[0])) { writeError("Relay accepts no argument, start, serve or stop."); return 1; }
  for (const deadline = Date.now() + OWNER_WAIT_MS; ;) {
    let publish: (generation: string | undefined) => void = () => undefined;
    const published = new Promise<string | undefined>(resolve => { publish = resolve; });
    const lock = await bind(lockPort, socket => {
      socket.on("error", () => { socket.destroy(); });
      void published.then(generation => { if (generation === undefined) socket.destroy(); else socket.end(`${RELAY_PUBLISHED}${generation}\n`, () => { socket.destroy(); }); });
    });
    if (lock !== undefined) return await startOwner(args, start, lock, publish);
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

function requireProductionRelease(): void {
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  let head = "unknown";
  try {
    head = git("rev-parse", "--verify", "HEAD");
    const expected = join(realpathSync(homedir()), "Projects", "hr-relay-production");
    if (ROOT !== expected || realpathSync(git("rev-parse", "--show-toplevel")) !== ROOT) {
      throw new Error(`Start production from ${expected}.`);
    }
    if (git("remote", "get-url", "origin") !== "https://github.com/julianthant/hr-relay.git") {
      throw new Error("Expected the HR Relay origin.");
    }
    const tags = git("tag", "--points-at", head).split("\n");
    if (git("rev-parse", "--abbrev-ref", "HEAD") !== "HEAD" || !tags.some(tag => /^v\d{4}\.\d{2}\.\d{2}(?:\.[1-9]\d*)?$/u.test(tag))) {
      throw new Error("Detach HEAD at a release tag.");
    }
    git("merge-base", "--is-ancestor", head, "refs/remotes/origin/main");
    if (git("status", "--porcelain", "--untracked-files=all") !== "") throw new Error("Preserve local changes before starting.");
  } catch (cause) {
    const error = new Error(`Cannot start production from ${ROOT} at HEAD ${head}. Expected a clean release of origin/main.`, { cause });
    error.name = "ProductionCheckoutError";
    throw error;
  }
}

async function startOwner(args: readonly string[], start: ReturnType<typeof startOptions>, lock: Server, publish: (id: string | undefined) => void) {
  const { outdir, entry, write, writeError, launcher, launcherOptions } = start;
  if (args[0] === "stop") {
    publish(undefined);
    lock.close();
    writeError("Relay is not running.");
    return 1;
  }
  const address = lock.address();
  if (address === null || typeof address === "string") {
    publish(undefined);
    lock.close();
    writeError(BUILD_FAILED);
    return 1;
  }
  let generation: string;
  try { generation = await compile(lock, address.port, outdir, write); }
  catch {
    publish(undefined);
    lock.close();
    writeError(BUILD_FAILED);
    return 1;
  }
  const bundled = await launcher(join(outdir, generation));
  publish(generation);
  const backendArguments = launcherOptions.backendArguments ?? [entry(generation)];
  return await bundled.runRelayCommand(args, { ...launcherOptions, backendArguments, bind: lock, lockPort: address.port });
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
  if (process.argv[2] !== "stop" && (process.env.RELAY_RUNTIME_PROFILE ?? "production") === "production") requireProductionRelease();
  process.exitCode = await startRelayFromCheckout(process.argv.slice(2));
}
