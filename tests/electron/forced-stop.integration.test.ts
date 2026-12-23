import assert from "node:assert/strict";
import { once } from "node:events";
import { it, vi } from "vitest";
import { forceStop } from "../../electron/forced-stop.js";
import { observePid } from "../../src/backend/storage/admission/process-identity.js";
import { testProcessImport } from "../support/compiled-process.js";
import { startHungBrowser } from "../support/helpers/browser-owner.js";
import { startOwnedChild } from "../support/helpers/owned-child.js";
import { scaledMs } from "../support/time-scale.js";

const timeout = scaledMs(5000);
const fixture = new URL("../support/helpers/browser-owner.ts", import.meta.url);
const backend = [
  `import { startHungBrowser } from ${JSON.stringify(fixture.href)};`,
  "const browser = await startHungBrowser();",
  "process.stdout.write(String(browser.child.pid));",
].join(" ");

it.skipIf(process.platform === "win32")("ends a detached browser that ignores SIGTERM and its pipe while another owner's browser survives", async () => {
  const options = { command: process.execPath, readyMs: timeout, stopMs: timeout, skipTerm: true };
  const foreign = await startHungBrowser();
  try {
    let browserPid = 0;
    const parent = await startOwnedChild({
      ...options, args: ["--import", testProcessImport(), "--input-type=module", "--eval", backend], expectedExit: "SIGKILL",
      async ready(child, signal) {
        const message: unknown = (await once(child.stdout, "data", { signal }))[0];
        browserPid = Number(message);
        assert.ok(Number.isSafeInteger(browserPid) && browserPid > 1);
      },
    });
    try {
      assert.equal(observePid(browserPid).state, "alive");
      assert.deepEqual(forceStop(parent.child), []);
      await vi.waitFor(() => assert.equal(observePid(browserPid).state, "gone"), { timeout });
      assert.ok(foreign.child.pid);
      assert.equal(observePid(foreign.child.pid).state, "alive");
      assert.equal(foreign.child.signalCode, null);
    } finally {
      await parent.stop();
    }
  } finally {
    await foreign.stop();
  }
}, scaledMs(25_000));
