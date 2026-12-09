import "../../../storage/sqlite/dashboard-background-read-worker.js";
import { runReadLaneWorker } from "../../../storage/sqlite/dashboard-read-lane-worker.js";

const navigation = new Map<string, () => Promise<unknown>>([
  [new URL("../../registries/task-registry.js", import.meta.url).href, () => import("../../registries/task-registry.js")],
  [import.meta.resolve("../../../runs/queries/bootstrap.js"), () => import("../../../runs/queries/bootstrap.js")],
  [import.meta.resolve("./activity.js"), () => import("./activity.js")],
  [import.meta.resolve("./notification-sources.js"), () => import("./notification-sources.js")],
  [import.meta.resolve("./notification-wiring.js"), () => import("./notification-wiring.js")],
  [import.meta.resolve("./queue.js"), () => import("./queue.js")],
  [import.meta.resolve("./run-detail.js"), () => import("./run-detail.js")],
  [import.meta.resolve("./settings.js"), () => import("./settings.js")],
]);
const search = new Map<string, () => Promise<unknown>>([
  [import.meta.resolve("../../../runs/queries/calendar.js"), () => import("../../../runs/queries/calendar.js")],
  [import.meta.resolve("./assistant-failure-patterns.js"), () => import("./assistant-failure-patterns.js")],
  [import.meta.resolve("./shell.js"), () => import("./shell.js")],
]);

runReadLaneWorker(new Map([...navigation, ...search]), { navigation: [...navigation.keys()], search: [...search.keys()] });
