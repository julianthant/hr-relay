import fs, { existsSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, sep } from "node:path";
import { vi } from "vitest";

export function refuseSynchronousRegistryReads(machine: string) {
  const isRegistryEvidence = (path: fs.PathLike) => typeof path === "string" && (path === machine || path.startsWith(machine + sep));
  const stat = fs.lstatSync, read = fs.readdirSync;
  const statSpy = vi.spyOn(fs, "lstatSync").mockImplementation((...args) => {
    if (isRegistryEvidence(args[0])) throw new Error("synchronous profile witness");
    return Reflect.apply(stat, fs, args);
  });
  const readSpy = vi.spyOn(fs, "readdirSync").mockImplementation((...args) => {
    if (isRegistryEvidence(args[0])) throw new Error("synchronous profile inventory");
    return Reflect.apply(read, fs, args);
  });
  syncBuiltinESMExports();
  return () => {
    statSpy.mockRestore();
    readSpy.mockRestore();
    syncBuiltinESMExports();
  };
}

export function countMutexOpens(mutexPath: string, counter: { writes: number }) {
  const open = fs.openSync;
  vi.spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
    if (path === mutexPath && typeof flags === "number" && (flags & fs.constants.O_EXCL) !== 0) counter.writes++;
    return open(path, flags, mode);
  });
  syncBuiltinESMExports();
}

export function changeDuringFirstOpen(path: string, change: () => void) {
  const open = fs.openSync;
  const observed = { changed: false };
  vi.spyOn(fs, "openSync").mockImplementation((target, flags, mode) => {
    if (target === path && !observed.changed) {
      observed.changed = true;
      change();
    }
    return open(target, flags, mode);
  });
  syncBuiltinESMExports();
  return observed;
}

export const PEER_CONTROL_SCRIPT = `
    import fs from "node:fs";
    import { join } from "node:path";
    import { WorkerRuntimeLifetimeLock } from "./src/backend/storage/admission/lifetime-lock.ts";
    import { acquireSharedRuntimeAdmission } from "./src/backend/storage/admission/admission.ts";
    import { withPrivateFileLock } from "./src/backend/storage/configuration/credential-safe-file.ts";
    const [root, phase, ready, finish, done, port] = process.argv.slice(1);
    const lifetime = await WorkerRuntimeLifetimeLock.receive(Number(port), () => process.exit(1));
    const machine = acquireSharedRuntimeAdmission(root, lifetime);
    const pause = () => {
      fs.writeFileSync(ready, "ready");
      const deadline = performance.now() + 10000;
      while (!fs.existsSync(finish)) {
        if (performance.now() > deadline) throw new Error("peer-control-barrier-expired");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
    };
    withPrivateFileLock(join(root, ".tracker", "control"), ".installation-mutation.lock", () => { if (phase === "held") pause(); });
    if (phase === "released") pause();
    machine.release(); fs.writeFileSync(done, "done");
    process.exit(0);
`;

export function finishPeerDuringProfileRead(paths: Readonly<Record<"profilesPath" | "mutex" | "finish" | "done", string>>) {
  const { profilesPath, mutex, finish, done } = paths;
  const realOpen = fs.openSync, realWrite = fs.writeFileSync;
  const observed = { crossed: false, mutexWrites: 0 };
  vi.spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
    if (path === mutex && typeof flags === "number" && (flags & fs.constants.O_EXCL) !== 0) observed.mutexWrites++;
    if (!observed.crossed && path === profilesPath) {
      observed.crossed = true;
      realWrite(finish, "finish");
      const bound = performance.now() + 10_000;
      while (!existsSync(done)) {
        if (performance.now() > bound) throw new Error("peer-control-completion-unproved");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
    }
    return realOpen(path, flags, mode);
  });
  syncBuiltinESMExports();
  return observed;
}
