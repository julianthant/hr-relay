import { appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { threadName } from "node:worker_threads";

declare global {
  var relayLaneMark: ((phase: string) => void) | undefined;
  var relayLaneOpen: (<T>(open: () => T) => T) | undefined;
}

const diagnosticRoot = tmpdir();
if (threadName && /^seed-[a-zA-Z0-9]{6}$/u.test(basename(diagnosticRoot))) {
  const { machineMonotonicMs } = await import("../../../../rules/time/clock.js");
  globalThis.relayLaneMark = phase => {
    appendFileSync(join(diagnosticRoot, "first-read-lanes"), `${JSON.stringify([threadName, phase, machineMonotonicMs()])}\n`, { mode: 0o600 });
  };
  globalThis.relayLaneOpen = open => {
    globalThis.relayLaneMark?.("open-start");
    const opened = open();
    globalThis.relayLaneMark?.("opened");
    return opened;
  };
}

function markedLoad<T>(name: "module" | "model", load: () => Promise<T>): () => Promise<T> {
  return async () => {
    globalThis.relayLaneMark?.(`${name}-load-start`);
    const loaded = await load();
    globalThis.relayLaneMark?.(`${name}-load-end`);
    return loaded;
  };
}

globalThis.relayLaneMark?.("entry");
await import("../../../storage/sqlite/dashboard-background-read-worker.js");
const { runReadLaneWorker } = await import("../../../storage/sqlite/dashboard-read-lane-worker.js");
globalThis.relayLaneMark?.("shared-loaded");

const taskRegistry = new URL("../../registries/task-registry.js", import.meta.url).href;
const navigation = new Map<string, () => Promise<unknown>>([
  [taskRegistry, () => import("../../registries/task-registry.js")],
  [import.meta.resolve("../../../runs/queries/bootstrap.js"), () => import("../../../runs/queries/bootstrap.js")],
]);
const activityModule = import.meta.resolve("./activity.js");
navigation.set(activityModule, () => import("./activity.js"));
navigation.set(import.meta.resolve("./queue.js"), () => import("./queue.js"));
navigation.set(import.meta.resolve("./run-detail.js"), () => import("./run-detail.js"));
navigation.set(import.meta.resolve("./settings.js"), () => import("./settings.js"));

const search = new Map<string, () => Promise<unknown>>([
  [import.meta.resolve("../../../runs/queries/calendar.js"), () => import("../../../runs/queries/calendar.js")],
  [import.meta.resolve("./assistant-failure-patterns.js"), () => import("./assistant-failure-patterns.js")],
  [import.meta.resolve("./shell.js"), () => import("./shell.js")],
]);

const loaders = [...navigation, ...search].map(([module, load]) => [module, markedLoad("module", load)] as const);
runReadLaneWorker(new Map(loaders), {
  navigation: [...navigation.keys()], search: [...search.keys()], prerequisites: new Map([[activityModule, taskRegistry]]),
}, markedLoad("model", () => import("./notification-model.js")));
