import type { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { Server } from "node:net";
import { join } from "node:path";
import { expect } from "vitest";
import { bindLauncherLock, closeServer } from "../../../../scripts/dev/launcher-bind.js";
import { backendBundle } from "../../../../scripts/dev/relay-start.js";

const heldLaunchers = new Set<Server>();

export async function syntheticLauncherLock(closed: () => void = () => undefined) {
  const server = await bindLauncherLock(0);
  if (server === undefined) throw new Error("Missing synthetic launcher bind.");
  heldLaunchers.add(server);
  return { server, isHeld: () => server.listening, close: async () => {
    heldLaunchers.delete(server);
    await closeServer(server);
    closed();
  } };
}

async function sharedLauncherBuild(checkout: string, message: unknown, handle: unknown, operations: string[]) {
  const address = handle instanceof Server && heldLaunchers.has(handle) ? handle.address() : null;
  if (address === null || typeof address === "string") throw new Error("The build did not receive the held launcher listener.");
  expect(message).toEqual({ type: "relay-build-bound", lockPort: address.port, outdir: backendBundle(checkout).outdir });
  expect(await bindLauncherLock(address.port)).toBeUndefined();
  operations.push("bound backend build");
}

export function syntheticBoundBuild<T extends EventEmitter>(create: () => T, checkout: string, operations: string[], exitCode: () => number) {
  return (path: string | URL, args?: readonly string[], options?: object): T => {
    expect([path, args, options]).toEqual([join(checkout, "scripts", "build", "backend.ts"), ["bound"],
      { cwd: checkout, execArgv: ["--import", "tsx"], stdio: ["ignore", "inherit", "inherit", "ipc"] }]);
    const child = create(), generation = "c".repeat(64), { outdir, entry } = backendBundle(checkout), code = exitCode();
    const publish = () => {
      mkdirSync(join(outdir, generation), { recursive: true });
      writeFileSync(entry(generation), "");
      writeFileSync(join(outdir, "current"), generation);
      child.emit("message", { type: "relay-built", generation });
    };
    Object.defineProperty(child, "send", { value: (message: unknown, handle: unknown, sent: (error: Error | null) => void) => {
      void sharedLauncherBuild(checkout, message, handle, operations).then(code === 0 ? publish : undefined)
        .then(() => child.emit("exit", code, null), (error: unknown) => {
          operations.push(String(error));
          child.emit("exit", 1, null);
        });
      sent(null);
      return true;
    } });
    return child;
  };
}
