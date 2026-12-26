import { observeProcessIdentity } from "../src/backend/storage/admission/process-identity.ts";
import { browserOwnerArgument } from "../src/backend/runtime/browser/browser-owner.ts";
import { spawnSync, type ChildProcess } from "node:child_process";

type Failure = { code: "BROWSER_CLOSURE_UNPROVED"; pid: number };
type Observation = { pid: number; parent: number; group: number; stopped: boolean; started: string; command: string };

function readProcesses() {
  const locale = process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8";
  const result = spawnSync("/bin/ps", ["-axww", "-o", "pid=,ppid=,pgid=,stat=,lstart=,command="], {
    encoding: "utf8", timeout: 5000, killSignal: "SIGKILL", maxBuffer: 32 * 1024 * 1024, env: { LANG: locale, LC_ALL: locale, TZ: "UTC" },
  });
  if (result.error || result.status !== 0 || result.stderr !== "") throw new Error("BROWSER_CLOSURE_UNPROVED", { cause: result.error });
  return result.stdout;
}

function snapshot(text: string, backend: number, parent: number) {
  const rows = new Map<number, Observation>();
  for (const line of text.trimEnd().split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+([A-Z][a-z]{2} [A-Z][a-z]{2} +\d{1,2} \d\d:\d\d:\d\d \d{4})\s+(.*)$/su.exec(line);
    if (!match || rows.has(Number(match[1]))) throw new Error("BROWSER_CLOSURE_UNPROVED");
    const pid = Number(match[1]);
    rows.set(pid, { pid, parent: Number(match[2]), group: Number(match[3]), stopped: match[4].startsWith("T"), started: match[5], command: match[6] });
  }
  const root = rows.get(backend);
  if (!root?.stopped || root.parent !== parent || root.group !== backend) throw new Error("BROWSER_CLOSURE_UNPROVED");
  return rows;
}

function owned(browser: Observation, owner: Observation, observe: typeof observeProcessIdentity) {
  const observed = observe(owner.pid);
  const { command, pid, group } = browser;
  const directory = / --user-data-dir=(\/.+?) --(?:no-first-run|remote-debugging-pipe)(?: |$)/u.exec(command)?.[1];
  return observed.state === "alive" && directory !== undefined && owner.stopped && pid > 1 && pid <= 0x7fff_ffff && pid === group
    && command.includes(` ${browserOwnerArgument(owner.pid, observed.identity.startToken, directory)} `)
    && / --remote-debugging-pipe(?: |$)/u.test(command)
    && command.split(" --user-data-dir=").length === 2;
}

function unchanged(first: Observation, next: Observation | undefined) {
  return next !== undefined && first.parent === next.parent && first.group === next.group
    && first.started === next.started && first.command === next.command;
}

const system = { observe: observeProcessIdentity, parent: process.pid, read: readProcesses, signal: (pid: number, signal: NodeJS.Signals) => process.kill(pid, signal) };

function stopBrowser(browser: Observation, owner: Observation, current: Map<number, Observation>, ops: typeof system) {
  const nextOwner = current.get(owner.pid);
  if (!nextOwner?.stopped || !unchanged(owner, nextOwner) || !unchanged(browser, current.get(browser.pid)) || !owned(browser, owner, ops.observe)) {
    throw new Error("BROWSER_CLOSURE_UNPROVED");
  }
  ops.signal(-browser.pid, "SIGKILL");
}

export function forceStop(child: Pick<ChildProcess, "pid" | "kill">, ops = system): Failure[] {
  const failures: Failure[] = [];
  const backend = child.pid;
  if (backend === undefined || backend <= 1) throw new Error("BROWSER_CLOSURE_UNPROVED");
  try {
    ops.signal(-backend, "SIGSTOP");
    const first = snapshot(ops.read(), backend, ops.parent);
    const current = snapshot(ops.read(), backend, ops.parent);
    for (const browser of first.values()) {
      const owner = first.get(browser.parent);
      const marked = browser.command.includes(" --relay-browser-owner=");
      if (browser.parent === 1 && marked) failures.push({ code: "BROWSER_CLOSURE_UNPROVED", pid: browser.pid });
      if (owner?.group !== backend || !marked && !browser.command.includes(" --remote-debugging-pipe")) continue;
      try {
        stopBrowser(browser, owner, current, ops);
      } catch {
        failures.push({ code: "BROWSER_CLOSURE_UNPROVED", pid: browser.pid });
      }
    }
  } catch {
    failures.push({ code: "BROWSER_CLOSURE_UNPROVED", pid: backend });
  } finally {
    child.kill("SIGKILL");
  }
  return failures;
}

export function forceWindowsStop(job: { child: ChildProcess; kill: () => boolean }): Failure[] {
  if (job.kill()) return [];
  job.child.kill();
  return [{ code: "BROWSER_CLOSURE_UNPROVED", pid: job.child.pid! }];
}

export function reconcileBackendExit(child: ChildProcess, job?: { reconcileExit: () => void }) {
  if (job) {
    try {
      job.reconcileExit();
    } catch (error) {
      return String(error);
    }
  } else {
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
    }
  }
  return undefined;
}
