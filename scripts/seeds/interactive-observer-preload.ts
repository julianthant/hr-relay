import childProcess, { ChildProcess } from "node:child_process";
import dgram from "node:dgram";
import dns from "node:dns";
import { syncBuiltinESMExports } from "node:module";
import { Server, Socket } from "node:net";
import workerThreads from "node:worker_threads";

function refuse(owner: object, boundary: "command" | "network", names: readonly string[]): void {
  for (const name of names) {
    Reflect.set(owner, name, function refused(): never { throw new Error(`interactive-rehearsal-${boundary}-refused`); });
  }
}

const isResolver = (name: string): boolean => /^(?:lookup|resolve|reverse)/u.test(name);

refuse(Socket.prototype, "network", ["connect"]);
refuse(Server.prototype, "network", ["listen"]);
refuse(dgram.Socket.prototype, "network", ["bind", "connect", "send"]);
for (const owner of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
  refuse(owner, "network", Object.getOwnPropertyNames(owner).filter(isResolver));
}
refuse(ChildProcess.prototype, "command", ["spawn"]);
refuse(childProcess, "command", ["spawnSync", "execSync", "execFileSync"]);
refuse(workerThreads, "command", ["Worker"]);
syncBuiltinESMExports();
