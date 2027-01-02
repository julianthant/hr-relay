import { spawn } from "node:child_process";
import { MessagePort, parentPort, workerData } from "node:worker_threads";
import { z } from "zod";
import { machineMonotonicMs } from "../../../rules/time/clock.js";
import { queryLoop } from "./windows-process-query.js";

if (parentPort !== null) {
  const Request = z.strictObject({
    root: z.string().min(1), volume: z.string().min(1), ready: z.instanceof(Int32Array), port: z.instanceof(MessagePort),
  });
  const parent = parentPort;
  const startup = z.instanceof(Int32Array).parse(workerData);
  function mark(index: number) {
    const elapsed = (Math.floor(machineMonotonicMs()) - Atomics.load(startup, 5)) >>> 0;
    Atomics.store(startup, index, Math.max(1, elapsed));
  }
  mark(1);
  function signalStartup(status: 1 | 55 | -1) {
    if (Atomics.compareExchange(startup, 0, 0, status) === 0) Atomics.notify(startup, 0);
  }

  const child = spawn("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    ["-NoProfile", "-NonInteractive", "-InputFormat", "None", "-Command", `$relayPid = ${process.pid}\n${queryLoop}`], { windowsHide: true });
  let pending: z.infer<typeof Request> | undefined;
  let serial = 0;
  let compiled = false;
  let closing = false;
  let failed = false;
  let output = "";

  function respond(status: number, stdout: string) {
    if (!pending) return;
    const { port, ready } = pending;
    pending = undefined;
    port.postMessage({ status, stdout });
    port.close();
    Atomics.store(ready, 0, 1);
    Atomics.notify(ready, 0);
  }

  function abort() {
    if (!compiled) signalStartup(-1);
    failed = true;
    if (child.exitCode === null && !child.killed) child.kill();
  }

  const markers = ["powershell", "compiling", "compiled"];
  let marker = 0;
  function readStartup() {
    while (output.includes("\n")) {
      const expected = markers[marker] + "\r\n";
      if (!output.startsWith(expected)) return abort();
      output = output.slice(expected.length);
      mark(marker + 2);
      if (++marker === markers.length) {
        if (output) return abort();
        compiled = true;
        signalStartup(1);
        return;
      }
    }
  }

  function read(chunk: string) {
    if (failed) return;
    output += chunk;
    if (output.length > 1024 * 1024) return abort();
    if (!compiled) return readStartup();
    if (!output.includes("\n")) return;
    const prefix = String(serial) + ":";
    if (!pending || !output.startsWith(prefix) || !output.endsWith("\r\n") || output.indexOf("\n") !== output.length - 1) return abort();
    const value = output.slice(prefix.length, -2);
    output = "";
    respond(0, value);
  }

  child.stdout.setEncoding("utf8").on("data", read);
  child.stderr.on("data", abort);
  child.on("error", abort);
  child.stdin.on("error", abort);
  child.stdout.on("error", abort);
  child.stderr.on("error", abort);
  child.once("close", (code, signal) => {
    if (!compiled) signalStartup(code === 55 ? 55 : -1);
    if (!pending && (failed || signal || output || !closing || code !== 0)) process.exitCode = 1;
    respond(failed || signal || output || !code ? -1 : code, "");
    parent.close();
  });
  parent.on("message", (message: unknown) => {
    if (message === "abort" || pending || closing) return abort();
    if (message === "close") {
      closing = true;
      child.stdin.end();
      setTimeout(abort, 10_000).unref();
      return;
    }
    const request = Request.safeParse(message);
    if (!compiled || !request.success) return abort();
    pending = request.data;
    const encode = (value: string) => Buffer.from(value).toString("base64");
    child.stdin.write(`${++serial}:${encode(pending.root)}:${encode(pending.volume)}\n`);
  });
}
