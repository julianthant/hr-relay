import { spawn } from "node:child_process";
import { closeSync, readSync } from "node:fs";
import { isMainThread } from "node:worker_threads";

function waitForAssignment(fd: number) {
  const assigned = Buffer.alloc(1);
  try {
    if (readSync(fd, assigned) !== 1 || assigned[0] !== 1) throw new Error("worker-job-assignment-required");
  } finally {
    closeSync(fd);
  }
}

function launchBrowser() {
  const [command, ...args] = process.argv.slice(2);
  try {
    const browser = spawn(command, args, { stdio: ["ignore", "ignore", "inherit", 3, 4], windowsHide: false, detached: false });
    browser.once("exit", code => { process.exitCode = code ?? 1; });
  } finally {
    try {
      closeSync(3);
    } finally {
      closeSync(4);
    }
  }
}

if (process.platform === "win32" && isMainThread) {
  const preload = process.execArgv.shift();
  if (preload === undefined && /[\\/]windows-worker-job\.[jt]s$/u.test(process.argv[1])) {
    waitForAssignment(5);
    launchBrowser();
  } else {
    if (!preload?.startsWith("--import=file:") || !/\/windows-worker-job\.[jt]s$/u.test(preload)) throw new Error("worker-job-gate-required");
    waitForAssignment(4);
  }
}
