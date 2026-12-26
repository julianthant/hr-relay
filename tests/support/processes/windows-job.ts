import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { jobRequest, profileId, startJobFixture } from "../helpers/windows-job-request.js";

const [root, mode] = process.argv.slice(2);
if (mode === "backend") {
  const { spawnWorkerProcess } = await import("../../../src/backend/app/composition/dashboard/worker-spawner.js");
  const worker = spawnWorkerProcess(jobRequest(root, "browser"));
  await once(worker.child, "message");
  process.send?.("ready");
} else if (mode === "idle") {
  process.on("message", () => undefined);
  process.send?.("ready");
} else {
  const first = await startJobFixture();
  const tree = [process.pid, first.child.pid];
  if (mode === "browser") {
    const { chromium } = await import("playwright");
    const server = await chromium.launchServer({ channel: "msedge", chromiumSandbox: true, headless: true });
    const browser = await chromium.connect(server.wsEndpoint());
    const page = await browser.newPage();
    await page.setContent("<title>synthetic</title>");
    if (await page.title() !== "synthetic") throw new Error("renderer failed");
    tree.push(server.process().pid);
  }
  writeFileSync(join(root, "tree"), tree.join(","));
  process.on("message", (message: unknown) => {
    if (typeof message !== "object" || message === null || Reflect.get(message, "kind") !== "worker-stop") throw new Error("expected stop");
    writeFileSync(join(root, "receipt"), mode === "cooperate" ? "closed" : "attempting");
    if (mode === "cooperate") process.exit(0);
  });
  process.send?.({ kind: "worker-ready", workerId: "person-lookup-worker-1", pid: process.pid, profileId,
    sessionGeneration: 3, browserSystems: [], activity: { state: "idle" } });
}
