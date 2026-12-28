import childProcess, { ChildProcess } from "node:child_process";
import dgram from "node:dgram";
import dns from "node:dns";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { workerExecArgv } from "../../src/backend/app/host/backend-entry.js";
import { runtimeProfiles } from "../../src/models/config/define-runtime-isolation.js";

const PRELOAD = new URL("./interactive-preload.ts", import.meta.url).href;
const LOOPBACK: ReadonlySet<unknown> = new Set(["localhost", "127.0.0.1", "::1"]);
const INSTALLED_PORTS: ReadonlySet<unknown> = new Set(Object.values(runtimeProfiles)
  .flatMap(profile => Object.values(profile)).filter(value => typeof value === "number"));
const REFUSED_KEYCHAIN = `data:text/javascript,${encodeURIComponent('export class Entry { constructor() { throw new Error("interactive-rehearsal-keychain-refused"); } }')}`;

const refusal = (boundary: "network" | "command"): Error => new Error(`interactive-rehearsal-${boundary}-refused`);
const refuseNetwork = (): never => { throw refusal("network"); };

export const guardedEntry = (entry: URL): string[] => [...workerExecArgv(["--conditions=development", "--import", PRELOAD]), fileURLToPath(entry)];

function admitsConnection(args: readonly unknown[]): boolean {
  const [target, host]: readonly unknown[] = Array.isArray(args[0]) ? args[0] : args;
  if (typeof target === "object" && target !== null) {
    if ("path" in target && target.path !== undefined && target.path !== null) return false;
    const named = "host" in target ? target.host : undefined;
    return "port" in target && !INSTALLED_PORTS.has(Number(target.port)) && LOOPBACK.has(named ?? "localhost");
  }
  const port = Number(target);
  return Number.isInteger(port) && !INSTALLED_PORTS.has(port) && LOOPBACK.has(typeof host === "string" ? host : "localhost");
}

function admitsCommand(file: unknown, args: readonly unknown[]): boolean {
  if (file === "/bin/ps") return true;
  if (file !== process.execPath) return false;
  const loader = args.indexOf("--import");
  return loader !== -1 && args[loader + 1] === PRELOAD || args[0] === "--input-type=commonjs" && args[1] === "-e";
}

function guardConnections(): void {
  const connect: unknown = Reflect.get(Socket.prototype, "connect");
  if (typeof connect !== "function") throw refusal("network");
  Reflect.set(Socket.prototype, "connect", function (this: Socket, ...args: unknown[]): unknown {
    return admitsConnection(args) ? Reflect.apply(connect, this, args) : this.destroy(refusal("network"));
  });
  for (const owner of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
    for (const name of Object.getOwnPropertyNames(owner)) {
      if (/^(?:resolve|reverse|lookupService)/u.test(name)) Reflect.set(owner, name, refuseNetwork);
    }
  }
  for (const name of ["bind", "connect", "send"]) Reflect.set(dgram.Socket.prototype, name, refuseNetwork);
}

function guardCommands(): void {
  const spawn: unknown = Reflect.get(ChildProcess.prototype, "spawn"), { spawnSync } = childProcess;
  if (typeof spawn !== "function") throw refusal("command");
  Reflect.set(ChildProcess.prototype, "spawn", function (this: ChildProcess, options: Readonly<{ file: unknown; args?: readonly unknown[] }>): unknown {
    if (!admitsCommand(options.file, (options.args ?? []).slice(1))) throw refusal("command");
    return Reflect.apply(spawn, this, [options]);
  });
  Reflect.set(childProcess, "spawnSync", (file: string, args: unknown, options: unknown): unknown => {
    if (!admitsCommand(file, Array.isArray(args) ? args : [])) throw refusal("command");
    return Reflect.apply(spawnSync, childProcess, [file, args, options]);
  });
  for (const name of ["execSync", "execFileSync"]) Reflect.set(childProcess, name, () => { throw refusal("command"); });
}

export function installInteractiveIsolation(): void {
  registerHooks({ resolve: (specifier, context, next) => specifier === "@napi-rs/keyring"
    ? { url: REFUSED_KEYCHAIN, shortCircuit: true } : next(specifier, context) });
  guardConnections();
  guardCommands();
  syncBuiltinESMExports();
}
