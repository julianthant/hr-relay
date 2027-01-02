import { subscribe } from "node:diagnostics_channel";
import fs from "node:fs";
import process from "node:process";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import { URL } from "node:url";

const witnessEntry = "witness-write-worker.ts";

function observeSender(owner, sent, write) {
  const send = owner.send;
  owner.send = function (message, ...args) {
    const event = sent(message);
    if (event === undefined) return send.call(this, message, ...args);
    write(event);
    const callback = args.at(-1);
    if (typeof callback === "function") {
      args[args.length - 1] = error => {
        write(event + (error === null ? "-ok" : "-error"));
        callback(error);
      };
    }
    return send.call(this, message, ...args);
  };
}

function dashboardTrace(write) {
  const abort = globalThis.AbortController.prototype.abort;
  globalThis.AbortController.prototype.abort = function (reason) {
    const active = !this.signal.aborted;
    abort.call(this, reason);
    if (active && reason instanceof Error && reason.message === "health-observation-stopped") write("health-abort");
  };
  subscribe("tracing:child_process.spawn:end", ({ process: child }) => {
    if (child.spawnargs.some(arg => basename(arg) === witnessEntry)) child.once("spawn", () => traceWitnessChild(child, write));
  });
}

function traceWitnessChild(child, write) {
  observeSender(child, message => {
    if (message?.kind === "admit") return "parent-grant-send";
    if (message?.kind === "cancel") return "parent-cancel-send";
    if (Array.isArray(message)) return "parent-records-send";
  }, write);
  child.prependListener("message", message => {
    if (message?.kind === "request-admission") write("parent-request-received");
    if (message?.kind === "ready") write("parent-ready-received");
    if (message?.kind === "failed") write("parent-failed-received");
  });
  child.on("disconnect", () => write("parent-disconnected"));
  child.on("close", code => write(code === 0 ? "parent-close-0" : code === 1 ? "parent-close-1" : "parent-close-other"));
}

function admissionBarrier(directory, exitBeforeReady, write) {
  let held = false;
  const unlink = fs.unlinkSync;
  fs.unlinkSync = function (path) {
    unlink(path);
    if (held || typeof path !== "string" || !/^stopped-store-.*\.lock$/u.test(basename(path))) return;
    held = true;
    write("helper-witness-unlinked");
    const release = join(directory, "release-witness");
    const hold = new Int32Array(new SharedArrayBuffer(4));
    for (let remaining = 1_000; remaining > 0 && !fs.existsSync(release); remaining -= 1) Atomics.wait(hold, 0, 0, 20);
    if (!fs.existsSync(release)) {
      write("helper-barrier-expired");
      process.exit(1);
    }
    if (exitBeforeReady) {
      write("helper-fixture-exit");
      process.exit(1);
    }
  };
  syncBuiltinESMExports();
}

function helperTrace(directory, exitBeforeReady, write) {
  observeSender(process, message => {
    if (message?.kind === "request-admission") return "helper-request-send";
    if (message?.kind === "ready") return "helper-ready-send";
    if (message?.kind === "failed") return "helper-failed-send";
  }, write);
  process.on("message", message => {
    if (message?.kind === "admit") write("helper-grant-received");
    if (message?.kind === "cancel") write("helper-cancel-received");
  });
  process.on("disconnect", () => write("helper-disconnected"));
  admissionBarrier(directory, exitBeforeReady, write);
}

const { searchParams } = new URL(import.meta.url);
const directory = searchParams.get("directory");
const exitBeforeReady = searchParams.get("exitBeforeReady");
const dashboardEntry = searchParams.get("dashboardEntry");
if (!directory || !dashboardEntry || (exitBeforeReady !== "true" && exitBeforeReady !== "false")) throw new Error("invalid-witness-admission-fixture");

const write = token => fs.appendFileSync(join(directory, "witness-admission-trace"), token + "\n", { mode: 0o600 });
if (process.argv[1] === dashboardEntry) dashboardTrace(write);
if (basename(process.argv[1] ?? "") === witnessEntry) helperTrace(directory, exitBeforeReady === "true", write);
