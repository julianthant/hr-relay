import { once } from "node:events";

const mode = process.argv[2];
if (mode === "ignore") {
  process.on("SIGTERM", () => process.stdout.write("ignored"));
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
  process.stdout.write(`ready ${descendant.child.pid}`);
} else if (mode !== "silent") {
  if (mode === "fail") process.on("SIGTERM", () => process.exit(23));
  process.stdout.write("ready");
}
setInterval(() => {}, 1000);
