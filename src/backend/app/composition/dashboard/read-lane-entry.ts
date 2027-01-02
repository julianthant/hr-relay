import { runReadLaneWorker } from "../../../storage/sqlite/dashboard-read-lane-worker.js";
import { registerRunView } from "../../../storage/sqlite/read-model/run-views.js";

async function loadRunDetail() {
  const detail = await import("./run-detail.js");
  const { cancelledAnswerAudit } = await import("../../../runs/commands/command-kernel.js");
  detail.bindCancelledAnswerAudit(cancelledAnswerAudit);
  return detail;
}

registerRunView(async () => (await loadRunDetail()).createRunDetailView);

const taskRegistry = new URL("../../registries/task-registry.js", import.meta.url).href;
const navigation = new Map<string, () => Promise<unknown>>([
  [taskRegistry, () => import("../../registries/task-registry.js")],
  [import.meta.resolve("../../../storage/sqlite/dashboard-background-read-worker.js"), () => import("../../../storage/sqlite/dashboard-background-read-worker.js")],
  [import.meta.resolve("../../../runs/queries/bootstrap.js"), () => import("../../../runs/queries/bootstrap.js")],
]);
const activityModule = import.meta.resolve("./activity.js");
navigation.set(activityModule, () => import("./activity.js"));
navigation.set(import.meta.resolve("./queue.js"), () => import("./queue.js"));
navigation.set(import.meta.resolve("./run-detail.js"), loadRunDetail);
navigation.set(import.meta.resolve("./settings.js"), () => import("./settings.js"));

const search = new Map<string, () => Promise<unknown>>([
  [import.meta.resolve("../../../runs/queries/calendar.js"), () => import("../../../runs/queries/calendar.js")],
  [import.meta.resolve("./assistant-failure-patterns.js"), () => import("./assistant-failure-patterns.js")],
  [import.meta.resolve("./shell.js"), () => import("./shell.js")],
]);

runReadLaneWorker(new Map([...navigation, ...search]), {
  navigation: [...navigation.keys()], search: [...search.keys()], prerequisites: new Map([[activityModule, taskRegistry]]),
}, () => import("./notification-model.js"), async () => (await import("./queue.js")).createQueueView);
