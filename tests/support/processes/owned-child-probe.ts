import { once } from "node:events";

const mode = process.argv[2];
async function detachedProbe() {
  const { startOwnedChild } = await import("../helpers/owned-child.js");
  const descendant = await startOwnedChild({
    command: process.execPath,
    args: ["-e", 'process.on("SIGTERM", () => {}); process.stdout.write("ready"); setInterval(() => {}, 1000)'],
    readyMs: 5000,
    stopMs: 200,
    async ready(child, signal) {
      await once(child.stdout, "data", { signal });
    },
  });
  return descendant.child.pid;
}

async function leaveDescendant() {
  const pid = await detachedProbe();
  process.stderr.write(String(pid), () => process.exit(0));
}

if (mode === "ignore") {
  process.on("SIGTERM", () => process.stdout.write("ignored"));
  process.stdout.write(`ready ${await detachedProbe()}`);
} else if (mode !== "silent") {
  if (mode === "exit") process.stdin.once("data", () => { void leaveDescendant(); });
  if (mode === "during-stop") process.once("SIGTERM", () => { void leaveDescendant(); });
  if (mode === "stall") process.on("SIGTERM", () => {});
  if (mode === "fail") process.on("SIGTERM", () => process.exit(23));
  process.stdout.write("ready");
}
setInterval(() => {}, 1000);
