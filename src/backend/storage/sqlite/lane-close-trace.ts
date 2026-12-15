import { execFile } from "node:child_process";
import { existsSync, readFileSync, readlinkSync, readdirSync, writeFileSync, writeSync } from "node:fs";
import { threadId } from "node:worker_threads";

const marker = `/tmp/relay-lane-trace-${process.pid}`;
let enabled: boolean | undefined;
let lines = 0;
const hooks: { pause?: () => Promise<void> } = {};

export function enableLaneTrace(): void { writeFileSync(marker, "", { mode: 0o600 }); enabled = true; }
export function onLanePause(pause: () => Promise<void>): void { hooks.pause = pause; }
export function laneTracing(): boolean { return enabled ??= existsSync(marker); }

export function laneTrace(event: string): void {
  if (!laneTracing() || ++lines > 1_500) return;
  const line = `LANEDIAG t${threadId} ${(performance.timeOrigin + performance.now()).toFixed(1)} ${event}\n`;
  try { writeSync(2, line); } catch { lines--; }
}

export function recordModelThread(): void {
  if (!laneTracing()) return;
  try { writeFileSync(marker, readlinkSync("/proc/thread-self").split("/").at(-1) ?? ""); } catch { laneTrace("native thread id unavailable"); }
}

const read = (path: string) => { try { return readFileSync(path, "utf8").trim(); } catch { return "unavailable"; } };

function threadSample(tid: string): string {
  const base = `/proc/self/task/${tid}`;
  const stat = read(`${base}/stat`).split(") ").at(-1)?.split(" ") ?? [];
  const switches = [...read(`${base}/status`).matchAll(/ctxt_switches:\s+(\d+)/gu)].map(match => match[1]).join("/");
  return `${read(`${base}/comm`)} state ${stat[0]} utime ${stat[11]} stime ${stat[12]} wchan ${read(`${base}/wchan`)} syscall ${read(`${base}/syscall`).split(" ")[0]} switches ${switches}`;
}

export function sampleModelThread(label: string): void {
  if (!laneTracing()) return;
  const tid = read(marker);
  laneTrace(`${label} model thread ${/^\d+$/u.test(tid) ? threadSample(tid) : "unavailable"}`);
}

function nativeStack(tid: string): Promise<void> {
  return new Promise(resolve => {
    execFile("sudo", ["-n", "gdb", "-p", String(process.pid), "-batch", "-ex", "set pagination off", "-ex", "thread apply all bt 45"],
      { timeout: 20_000, maxBuffer: 32 * 1024 * 1024 }, (error, stdout) => {
        const section = stdout.split(/^Thread /mu).find(part => part.slice(0, 120).includes(`LWP ${tid})`));
        if (section === undefined) laneTrace(`native stack unavailable ${error === null ? "thread missing" : String(error.code)}`);
        else for (const frame of section.matchAll(/^#(\d+)\s+(?:0x[\da-f]+ in )?([^\s(]+)/gmu)) laneTrace(`native #${frame[1]} ${frame[2]?.slice(0, 140)}`);
        resolve();
      });
  });
}

export async function traceLaneDeadline(): Promise<void> {
  if (!laneTracing()) return;
  sampleModelThread("deadline");
  try { for (const tid of readdirSync("/proc/self/task").slice(0, 60)) laneTrace(`deadline thread ${threadSample(tid)}`); }
  catch { laneTrace("thread list unavailable"); }
  try { await hooks.pause?.(); } catch { laneTrace("script pause failed"); }
  sampleModelThread("after pause request");
  await nativeStack(read(marker));
  sampleModelThread("after native stack");
}
