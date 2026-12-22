import { execFileSync, fork, type ChildProcess } from "node:child_process";
import type { EventEmitter } from "node:events";
import { readFileSync, realpathSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const ROOT = resolve(import.meta.dirname, "../..");
const OWNER_WAIT_MS = 120_000;
const BUILD_FAILED = "Relay could not build its backend. Run npm run build:backend and retain the error.";
const RELEASE_TAG = /^v\d{4}\.\d{2}\.\d{2}(?:\.[1-9]\d*)?$/u;
const GIT_ID = /^[a-f0-9]{40}$/u;

interface ReleasePin {
  commit: string;
  tag: string;
  tree: string;
}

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
  runRelayCommand(args: readonly string[], options: RelayStartOptions & { bind?: Server; prepare?: () => Promise<void> }): Promise<number>;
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
export function forkBoundBuild(root: string): ChildProcess {
  return fork(join(root, "scripts", "build", "backend.ts"), ["bound"], { cwd: root, execArgv: ["--import", "tsx"], stdio: ["ignore", "inherit", "inherit", "ipc"] });
}
function compile(lock: Server, lockPort: number, outdir: string, write: (message: string) => void): Promise<string> {
  const child = forkBoundBuild(ROOT);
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

function startOptions(options: RelayStartOptions, release?: { pin: ReleasePin; controller: ReturnType<typeof watchReleaseController> }) {
  const { outdir, entry } = backendBundle(ROOT, options.outdir);
  const lockPort = options.lockPort ?? profileLauncherPort();
  const write = options.write ?? (message => { process.stdout.write(`${message}\n`); });
  const writeError = options.writeError ?? (message => { process.stderr.write(`${message}\n`); });
  const { load: launcher = generationLauncher, ...launcherOptions } = options;
  return { outdir, entry, lockPort, write, writeError, launcher, launcherOptions, release };
}
export async function startRelayFromCheckout(args: readonly string[], options: RelayStartOptions = {}): Promise<number> {
  return await startRelay(args, startOptions(options));
}
async function startRelay(args: readonly string[], start: ReturnType<typeof startOptions>): Promise<number> {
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
    if (start.release !== undefined) throw new Error("The release launch requires exclusive launcher custody.");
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
export function assertGitEnvironment(message: string): void {
  if (Object.keys(process.env).some(key => key.startsWith("GIT_"))) throw new Error(message);
}
function requireProductionRelease(pin?: ReleasePin): void {
  const controls = pin === undefined ? [] : ["--no-replace-objects", "--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false"];
  const git = (...args: string[]) => execFileSync("git", [...controls, ...args], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  let head = "unknown";
  try {
    if (pin !== undefined) assertGitEnvironment("Remove Git environment overrides before starting the approved release.");
    head = git("rev-parse", "--verify", "HEAD");
    const expected = join(realpathSync(homedir()), "Projects", "hr-relay-production");
    if (ROOT !== expected || realpathSync(git("rev-parse", "--show-toplevel")) !== ROOT) {
      throw new Error(`Start production from ${expected}.`);
    }
    if (git("remote", "get-url", "origin") !== "https://github.com/julianthant/hr-relay.git") {
      throw new Error("Expected the HR Relay origin.");
    }
    const tags = git("tag", "--points-at", head).split("\n");
    if (git("rev-parse", "--abbrev-ref", "HEAD") !== "HEAD" || !tags.some(tag => RELEASE_TAG.test(tag))) {
      throw new Error("Detach HEAD at a release tag.");
    }
    if (pin === undefined) {
      git("merge-base", "--is-ancestor", head, "refs/remotes/origin/main");
      if (git("status", "--porcelain", "--untracked-files=all") !== "") throw new Error("Preserve local changes before starting.");
    } else {
      assertReleasePin(git, head, pin);
    }
  } catch (cause) {
    const error = new Error(`Cannot start production from ${ROOT} at HEAD ${head}. Expected a clean release of origin/main.`, { cause });
    error.name = "ProductionCheckoutError";
    throw error;
  }
}
function assertReleasePin(git: (...args: string[]) => string, head: string, { commit, tag, tree }: ReleasePin): void {
  if (git("status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none") !== ""
    || git("ls-files", "-v").split("\n").some(line => /^[a-zS] /u.test(line))) throw new Error("Preserve local changes before starting.");
  if (head !== commit || git("rev-parse", "--verify", `refs/tags/${tag}^{commit}`) !== commit
    || git("rev-parse", "--verify", "HEAD^{tree}") !== tree || git("rev-parse", "--verify", "HEAD") !== commit
    || git("rev-parse", "--verify", "refs/remotes/origin/main") !== commit) {
    throw new Error("Production checkout differs from the approved release pin.");
  }
}

type ReleaseChannel = Pick<NodeJS.Process, "connected" | "disconnect"> & Pick<EventEmitter, "emit" | "on" | "off"> & {
  send?: (message: { type: string; generation: string }, written: (error: Error | null) => void) => boolean;
  stderr: Pick<NodeJS.Process["stderr"], "write">;
};
export function watchReleaseController(channel: ReleaseChannel = process) {
  let generation: string | undefined;
  let prepared = false;
  let completed = false;
  let lost = false;
  const drain = () => {
    if (lost) return;
    lost = true;
    channel.stderr.write("Release launch verification was lost. Requesting graceful dashboard shutdown. Preserve this log.\n");
    channel.emit("SIGTERM");
  };
  const disconnected = () => { if (!completed) drain(); };
  const receive = (message: unknown) => {
    if (lost || completed || !prepared || generation === undefined || typeof message !== "object" || message === null
      || Object.keys(message).length !== 2 || !("type" in message) || message.type !== "relay-release-smoke-complete"
      || !("generation" in message) || message.generation !== generation) {
      drain();
      return;
    }
    completed = true;
    void sendReleaseProof(channel, "relay-release-smoke-acknowledged", generation).catch(drain);
  };
  channel.on("disconnect", disconnected).on("message", receive);
  return {
    prepare: async () => {
      if (lost || !channel.connected) throw new Error("The release launch channel closed before dashboard startup.");
      prepared = true;
    },
    publish: async (id: string) => {
      generation = id;
      await sendReleaseProof(channel, "relay-release-generation", id);
    },
    close: () => {
      channel.off("message", receive).off("disconnect", disconnected);
      if (channel.connected) channel.disconnect?.();
    },
  };
}
function sendReleaseProof(channel: ReleaseChannel, type: string, generation: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (channel.send === undefined || !channel.connected) {
      reject(new Error("Missing release launch channel."));
      return;
    }
    channel.send({ type, generation }, error => { if (error) reject(error); else resolve(); });
  });
}
async function startOwner(args: readonly string[], start: ReturnType<typeof startOptions>, lock: Server, publish: (id: string | undefined) => void) {
  const { outdir, entry, write, writeError, launcherOptions, release } = start;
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
  try {
    if (release !== undefined) requireProductionRelease(release.pin);
    generation = await compile(lock, address.port, outdir, write);
  } catch (error) {
    publish(undefined);
    lock.close();
    if (error instanceof Error && error.name === "ProductionCheckoutError") throw error;
    writeError(BUILD_FAILED);
    return 1;
  }
  const bundled = await loadOwnerGeneration(start, generation).catch((error: unknown) => {
    publish(undefined);
    lock.close();
    throw error;
  });
  publish(generation);
  const backendArguments = launcherOptions.backendArguments ?? [entry(generation)];
  return await bundled.runRelayCommand(args, { ...launcherOptions, backendArguments, bind: lock, lockPort: address.port,
    ...(release === undefined ? {} : { prepare: release.controller.prepare }) });
}

async function loadOwnerGeneration({ launcher, outdir, release }: ReturnType<typeof startOptions>, generation: string) {
  if (release !== undefined) requireProductionRelease(release.pin);
  const bundled = await launcher(join(outdir, generation));
  if (release !== undefined) {
    await release.controller.publish(generation);
    requireProductionRelease(release.pin);
  }
  return bundled;
}

async function runCommand(args: readonly string[]): Promise<number> {
  const [command, commit, tag, tree] = args;
  const production = (process.env.RELAY_RUNTIME_PROFILE ?? "production") === "production";
  if (command === "serve-release") {
    if (!production || args.length !== 4 || commit === undefined || tag === undefined || tree === undefined
      || !GIT_ID.test(commit) || !RELEASE_TAG.test(tag) || !GIT_ID.test(tree) || !process.connected || process.send === undefined) {
      throw new Error("Invalid approved release launch.");
    }
    const controller = watchReleaseController();
    try {
      const pin = { commit, tag, tree };
      requireProductionRelease(pin);
      return await startRelay(["serve"], startOptions({}, { pin, controller }));
    } finally { controller.close(); }
  }
  if (command !== "stop" && production) requireProductionRelease();
  return await startRelayFromCheckout(args);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
  process.exitCode = await runCommand(process.argv.slice(2));
}
