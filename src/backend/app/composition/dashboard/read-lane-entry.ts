import "../../../storage/sqlite/dashboard-background-read-worker.js";
import { runReadLaneWorker } from "../../../storage/sqlite/dashboard-read-lane-worker.js";

// Node before 26.14 aborts if a worker is terminated while evaluating an importer of a top-level-await module (nodejs/node#67550).
const afterTaskRegistry = (load: () => Promise<unknown>) => async () => {
  await import("../../registries/task-registry.js");
  return await load();
};

const navigation = new Map<string, () => Promise<unknown>>([
  [import.meta.resolve("../../../runs/queries/bootstrap.js"), () => import("../../../runs/queries/bootstrap.js")],
  [import.meta.resolve("./activity.js"), afterTaskRegistry(() => import("./activity.js"))],
  [import.meta.resolve("./notification-sources.js"), () => import("./notification-sources.js")],
  [import.meta.resolve("./notification-wiring.js"), afterTaskRegistry(() => import("./notification-wiring.js"))],
  [import.meta.resolve("./queue.js"), afterTaskRegistry(() => import("./queue.js"))],
  [import.meta.resolve("./run-detail.js"), afterTaskRegistry(() => import("./run-detail.js"))],
  [import.meta.resolve("./settings.js"), () => import("./settings.js")],
]);
const search = new Map<string, () => Promise<unknown>>([
  [import.meta.resolve("../../../runs/queries/calendar.js"), () => import("../../../runs/queries/calendar.js")],
  [import.meta.resolve("./assistant-failure-patterns.js"), afterTaskRegistry(() => import("./assistant-failure-patterns.js"))],
  [import.meta.resolve("./shell.js"), afterTaskRegistry(() => import("./shell.js"))],
]);

runReadLaneWorker(new Map([...navigation, ...search]), { navigation: [...navigation.keys()], search: [...search.keys()] });
