import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, it } from "vitest";
import { scaledMs } from "../../../support/time-scale.js";

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

const MODULES = {
  "awaited.mjs": "await 0;\n",
  "importer.mjs": `import { parentPort } from "node:worker_threads";
import "./awaited.mjs";
parentPort.postMessage("evaluating");
for (;;);
`,
  "main.mjs": `import { once } from "node:events";
import { Worker } from "node:worker_threads";
const worker = new Worker(new URL("./importer.mjs", import.meta.url));
await once(worker, "message");
await worker.terminate();
process.stdout.write("terminated");
`,
};

it("terminates a worker that is evaluating an importer of a top-level-await module without aborting the process", () => {
  const directory = mkdtempSync(join(tmpdir(), "relay-worker-termination-"));
  directories.push(directory);
  for (const [name, source] of Object.entries(MODULES)) writeFileSync(join(directory, name), source);

  const child = spawnSync(process.execPath, [join(directory, "main.mjs")], { encoding: "utf8", timeout: scaledMs(20_000) });

  assert.deepEqual({ signal: child.signal, status: child.status, stdout: child.stdout },
    { signal: null, status: 0, stdout: "terminated" }, child.stderr);
});
