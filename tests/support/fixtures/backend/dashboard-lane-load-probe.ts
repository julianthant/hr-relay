import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { parentPort, workerData } from "node:worker_threads";

const src = (path: string) => new URL(`../../../../src/backend/${path}`, import.meta.url).href;
const lane = ["storage/sqlite/dashboard-background-read-worker.js", "storage/sqlite/dashboard-read-lane-worker.js", "runs/queries/bootstrap.js",
  ...["activity", "notification-sources", "notification-wiring", "queue", "run-detail", "settings"].map(name => `app/composition/dashboard/${name}.js`)];
const first = (workerData as { first: string[] }).first;

let last = performance.now(), worst = 0;
const tick = setInterval(() => { const now = performance.now(); worst = Math.max(worst, now - last); last = now; }, 5);
const rows: string[] = [];
for (const path of [...first, ...lane]) {
  worst = 0;
  const started = last = performance.now();
  await import(src(path));
  const total = performance.now() - started;
  await delay(20);
  rows.push(`${path.slice(path.lastIndexOf("/") + 1, -3)} ${String(Math.round(total))}/${String(Math.round(worst))}`);
}
clearInterval(tick);
parentPort?.postMessage(rows.join(", "));
