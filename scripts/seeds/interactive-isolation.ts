import childProcess, { ChildProcess } from "node:child_process";
import dgram from "node:dgram";
import dns from "node:dns";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { Socket } from "node:net";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import workerThreads, { type WorkerOptions } from "node:worker_threads";
import { runtimeProfiles } from "../../src/models/config/define-runtime-isolation.js";
import { INTERACTIVE_PRELOAD, InteractiveRehearsalRefusedError } from "./interactive-launch.js";

const OBSERVER_PRELOAD = new URL("./interactive-observer-preload.ts", import.meta.url).href;
const PROCESS_LISTING = "/bin/ps";
const LOOPBACK: ReadonlySet<unknown> = new Set(["localhost", "127.0.0.1", "::1"]);
const INSTALLED_PORTS: ReadonlySet<unknown> = new Set(Object.values(runtimeProfiles)
  .flatMap(profile => Object.values(profile)).filter(value => typeof value === "number"));
const REFUSED_KEYCHAIN = `data:text/javascript,${encodeURIComponent('export class Entry { constructor() { throw new Error("interactive-rehearsal-keychain-refused"); } }')}`;

class InteractiveWorker extends workerThreads.Worker {
  constructor(filename: string | URL, options: WorkerOptions = {}) {
    super(filename, { ...options,
      execArgv: ["--require", fileURLToPath(INTERACTIVE_PRELOAD), ...(options.execArgv ?? process.execArgv)] });
  }
}

let installed = false;
export const interactiveIsolationInstalled = (): boolean => installed;

const refusal = (boundary: "network" | "command"): Error => new InteractiveRehearsalRefusedError(boundary);
const refuseNetwork = (): never => { throw refusal("network"); };
const refuseCommand = (): never => { throw refusal("command"); };
const settingOf = (settings: unknown, name: string): unknown =>
  typeof settings === "object" && settings !== null ? Reflect.get(settings, name) : undefined;

function admitsConnection(args: readonly unknown[]): boolean {
  const [target, host]: readonly unknown[] = Array.isArray(args[0]) ? args[0] : args;
  if (typeof target === "object" && target !== null) {
    if ("path" in target && target.path !== undefined && target.path !== null) return false;
    if (settingOf(target, "lookup") !== undefined) return false;
    const named = "host" in target ? target.host : undefined;
    return "port" in target && !INSTALLED_PORTS.has(Number(target.port)) && LOOPBACK.has(named ?? "localhost");
  }
  const port = Number(target);
  return Number.isInteger(port) && !INSTALLED_PORTS.has(port) && LOOPBACK.has(typeof host === "string" ? host : "localhost");
}

const isAbsolutePath = (value: unknown): boolean => typeof value === "string" && isAbsolute(value);

function guardedArguments(file: unknown, args: readonly unknown[]): readonly unknown[] {
  if (file === PROCESS_LISTING) return args;
  if (file !== process.execPath) return refuseCommand();
  const [flag, program, script, path] = args;
  if (flag === "--input-type=commonjs" && program === "-e" && typeof script === "string" && isAbsolutePath(path)) {
    return ["--import", OBSERVER_PRELOAD, ...args];
  }
  const loader = args.findIndex(argument => typeof argument !== "string" || !argument.startsWith("--conditions="));
  if (loader === -1 || args[loader] !== "--import" || args[loader + 1] !== INTERACTIVE_PRELOAD || !isAbsolutePath(args[loader + 2])) return refuseCommand();
  return args;
}

function refuseNodeOptions(names: readonly string[]): void {
  if (names.some(name => /^NODE_OPTIONS(?:=|$)/iu.test(name))) refuseCommand();
}

function refuseUnsafeSettings(file: unknown, settings: unknown): void {
  const shell = settingOf(settings, "shell"), environment = settingOf(settings, "env");
  if (shell !== undefined && shell !== false) refuseCommand();
  if (typeof environment === "object" && environment !== null) refuseNodeOptions(Object.keys(environment));
  else if (file !== PROCESS_LISTING) refuseCommand();
}

function guardLookup(owner: typeof dns | typeof dns.promises): void {
  const lookup: unknown = Reflect.get(owner, "lookup");
  if (typeof lookup !== "function") throw refusal("network");
  Reflect.set(owner, "lookup", (name: unknown, ...rest: unknown[]): unknown => {
    const result: unknown = LOOPBACK.has(name) ? Reflect.apply(lookup, owner, [name, ...rest]) : refuseNetwork();
    return result;
  });
}

function guardConnections(): void {
  const connect: unknown = Reflect.get(Socket.prototype, "connect");
  if (typeof connect !== "function") throw refusal("network");
  Reflect.set(Socket.prototype, "connect", function (this: Socket, ...args: unknown[]): unknown {
    const result: unknown = admitsConnection(args) ? Reflect.apply(connect, this, args) : this.destroy(refusal("network"));
    return result;
  });
  for (const owner of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
    for (const name of Object.getOwnPropertyNames(owner)) {
      if (/^(?:resolve|reverse|lookupService)/u.test(name)) Reflect.set(owner, name, refuseNetwork);
    }
  }
  guardLookup(dns);
  guardLookup(dns.promises);
  for (const name of ["bind", "connect", "send"]) Reflect.set(dgram.Socket.prototype, name, refuseNetwork);
}

type SpawnOptions = Readonly<{ file: unknown; args?: readonly unknown[]; envPairs?: readonly string[] }>;

function guardCommands(): void {
  const spawn: unknown = Reflect.get(ChildProcess.prototype, "spawn"), { spawnSync } = childProcess;
  if (typeof spawn !== "function") throw refusal("command");
  Reflect.set(ChildProcess.prototype, "spawn", function (this: ChildProcess, options: SpawnOptions): unknown {
    const [name, ...args] = options.args ?? [];
    refuseNodeOptions(options.envPairs ?? []);
    const result: unknown = Reflect.apply(spawn, this, [{ ...options, args: [name, ...guardedArguments(options.file, args)] }]);
    return result;
  });
  Reflect.set(childProcess, "spawnSync", (file: unknown, args: unknown, options: unknown): unknown => {
    const listed = Array.isArray(args), settings = listed ? options : args;
    refuseUnsafeSettings(file, settings);
    const result: unknown = Reflect.apply(spawnSync, childProcess, [file, guardedArguments(file, listed ? args : []), settings]);
    return result;
  });
  for (const name of ["execSync", "execFileSync"]) Reflect.set(childProcess, name, refuseCommand);
}

export function installInteractiveIsolation(): void {
  registerHooks({ resolve: (specifier, context, next) => specifier === "@napi-rs/keyring"
    ? { url: REFUSED_KEYCHAIN, shortCircuit: true } : next(specifier, context) });
  guardConnections();
  guardCommands();
  Reflect.set(workerThreads, "Worker", InteractiveWorker);
  syncBuiltinESMExports();
  installed = true;
}
