import assert from "node:assert/strict";
import { once } from "node:events";
import { startOwnedChild } from "./owned-child.js";
import { scaledMs } from "../time-scale.js";
import { browserOwnerArgument } from "../../../src/backend/runtime/browser/browser-owner.js";
import { observeProcessIdentity } from "../../../src/backend/storage/admission/process-identity.js";

export function expectedBrowserOwner(directory: string) {
  if (process.platform !== "darwin" && process.platform !== "linux") return [];
  const owner = observeProcessIdentity(process.pid);
  assert.equal(owner.state, "alive");
  return [browserOwnerArgument(process.pid, owner.identity.startToken, directory)];
}

export function startHungBrowser() {
  const directory = "/sample/José One";
  const hung = [
    'process.on("SIGTERM", () => process.stdout.write("ignored"));',
    'process.kill(process.pid, "SIGTERM");',
    `setTimeout(() => process.exit(1), ${scaledMs(30_000)});`,
  ].join(" ");
  return startOwnedChild({
    command: process.execPath,
    args: ["--eval", hung, "--", "--remote-debugging-pipe", ...expectedBrowserOwner(directory), `--user-data-dir=${directory}`, "--no-first-run"],
    readyMs: scaledMs(5000),
    stopMs: scaledMs(5000),
    skipTerm: true,
    async ready(child, signal) {
      const message: unknown = (await once(child.stdout, "data", { signal }))[0];
      assert.equal(String(message), "ignored");
    },
  });
}
