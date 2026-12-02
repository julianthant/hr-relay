// Node builtins and koffi only: the Electron shell imports this module directly.
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { closeSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export const GENERATION_NAME = /^[a-f0-9]{64}$/u;
const PIN = /^pin\.[a-f0-9-]{36}$/u;
const PIN_STAGE = /^pin\.[a-f0-9-]{36}\.[a-f0-9-]{36}\.tmp$/u;
const LOCK_FILE = ".build.lock";
const LOCK_TIMEOUT_MS = 300_000;

interface Koffi { load(path: string): { func(signature: string): (...args: unknown[]) => unknown }; address(value: unknown): bigint }

let tryLock: ((path: string) => (() => void) | undefined) | undefined;

/** One attempt at the exclusive lock on a file; a release, or undefined while another holder has it. The OS releases it when the holder dies. */
function lockAttempt(): (path: string) => (() => void) | undefined {
  if (tryLock !== undefined) return tryLock;
  const loaded: unknown = createRequire(import.meta.url)("koffi");
  if (typeof loaded !== "object" || loaded === null || typeof Reflect.get(loaded, "load") !== "function" || typeof Reflect.get(loaded, "address") !== "function") {
    throw new Error("relay-build-lock-unavailable");
  }
  const koffi = loaded as Koffi;
  if (process.platform === "win32") {
    const kernel = koffi.load("C:\\Windows\\System32\\kernel32.dll");
    const create = kernel.func("void * __stdcall CreateFileW(str16, uint32, uint32, void *, uint32, uint32, void *)");
    const close = kernel.func("int __stdcall CloseHandle(void *)");
    tryLock = path => {
      // GENERIC_READ | GENERIC_WRITE, no sharing, OPEN_ALWAYS: a second open fails until this handle closes.
      const handle = create(path, 0xC0000000, 0, null, 4, 0x80, null);
      const address = koffi.address(handle);
      if (address === 0n || address === -1n || address === 0xffffffffffffffffn) return undefined;
      return () => { close(handle); };
    };
  } else {
    const libc = koffi.load(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6");
    const flock = libc.func("int flock(int, int)");
    tryLock = path => {
      const fd = openSync(path, "a", 0o600);
      // LOCK_EX | LOCK_NB on this open file description; closing it releases the lock.
      if (flock(fd, 2 | 4) === 0) return () => { closeSync(fd); };
      closeSync(fd);
      return undefined;
    };
  }
  return tryLock;
}

/** Runs `work` while holding the output folder's one build lock: every publish, pointer switch, pin and prune of that folder happens under it. */
export async function withOutputLock<T>(outdir: string, work: () => T | Promise<T>, onBlocked?: () => void, timeoutMs = LOCK_TIMEOUT_MS): Promise<T> {
  const attempt = lockAttempt(), path = join(outdir, LOCK_FILE);
  let release = attempt(path);
  if (release === undefined) onBlocked?.();
  for (const deadline = Date.now() + timeoutMs; release === undefined; release = attempt(path)) {
    if (Date.now() >= deadline) throw new Error("relay-build-lock-timeout: another build of this folder did not finish");
    await sleep(50);
  }
  try { return await work(); } finally { release(); }
}

/**
 * The generation folder the `current` pointer file names: its first line is the current generation, its second the distinct one that current replaced,
 * so one rename switches both. Undefined when it names none.
 */
export function pointedGeneration(outdir: string, pointer: "current" | "previous"): string | undefined {
  try {
    const id = readFileSync(join(outdir, "current"), "utf8").split("\n")[pointer === "current" ? 0 : 1];
    return id !== undefined && GENERATION_NAME.test(id) ? join(outdir, id) : undefined;
  } catch { return undefined; }
}

export function currentGeneration(outdir: string): string | undefined { return pointedGeneration(outdir, "current"); }

/**
 * Under the build lock: selects the current generation, starts a process from it and pins the generation for this process and the started one,
 * all before any build can prune. Undefined when nothing is published. If the pin cannot be written, the started process and its group are
 * killed and reaped before the error is thrown, so nothing runs unpinned.
 */
export async function startPinned(outdir: string, start: (generation: string) => ChildProcess,
  onBlocked?: () => void): Promise<{ readonly generation: string; readonly pin: string; readonly child: ChildProcess } | undefined> {
  return await withOutputLock(outdir, async () => {
    const generation = currentGeneration(outdir);
    if (generation === undefined) return undefined;
    const child = start(generation);
    try {
      return { generation, child, pin: writePin(outdir, basename(generation), child.pid === undefined ? [process.pid] : [process.pid, child.pid]) };
    } catch (error) {
      if (child.pid !== undefined) await reap(child, child.pid);
      throw error;
    }
  }, onBlocked);
}

async function reap(child: ChildProcess, pid: number): Promise<void> {
  const exited = child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : once(child, "exit");
  child.kill("SIGKILL");
  // A detached child leads its own group; kill what it started too.
  if (process.platform !== "win32") {
    try { process.kill(-pid, "SIGKILL"); } catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error; }
  }
  await exited;
}

/** Names a generation as in use by these processes; write it under the output lock so no prune runs between reading and pinning. Replaces `path` when given. */
export function writePin(outdir: string, generation: string, pids: readonly number[], path = join(outdir, `pin.${randomUUID()}`)): string {
  const stage = `${path}.${randomUUID()}.tmp`;
  writeFileSync(stage, JSON.stringify({ generation, pids }), { flag: "wx", mode: 0o600 });
  renameSync(stage, path);
  return path;
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error instanceof Error && "code" in error && error.code === "EPERM"; }
}

/** Generation names that a live process pins; pins whose processes all died, and their interrupted stages, are removed. Call under the output lock. */
export function pinnedGenerations(outdir: string): Set<string> {
  const pinned = new Set<string>();
  for (const name of readdirSync(outdir)) {
    const path = join(outdir, name);
    if (PIN_STAGE.test(name)) { rmSync(path, { force: true }); continue; }
    if (!PIN.test(name)) continue;
    let pin: unknown;
    try { pin = JSON.parse(readFileSync(path, "utf8")); } catch { pin = undefined; }
    const generation: unknown = typeof pin === "object" && pin !== null ? Reflect.get(pin, "generation") : undefined;
    const pids: unknown = typeof pin === "object" && pin !== null ? Reflect.get(pin, "pids") : undefined;
    const live = typeof generation === "string" && GENERATION_NAME.test(generation) && Array.isArray(pids)
      && pids.some(pid => Number.isSafeInteger(pid) && typeof pid === "number" && pid > 0 && alive(pid));
    if (live) pinned.add(generation);
    else rmSync(path, { force: true });
  }
  return pinned;
}
