import "../../../../src/backend/storage/sqlite/dashboard-background-read-worker.js";
import { runReadLaneWorker } from "../../../../src/backend/storage/sqlite/dashboard-read-lane-worker.js";

const navigation = new Map<string, () => Promise<unknown>>([
  [import.meta.resolve("../../../../src/backend/runs/queries/bootstrap.js"), () => import("../../../../src/backend/runs/queries/bootstrap.js")],
  [import.meta.resolve("../../../../src/backend/app/composition/dashboard/activity.js"), () => import("../../../../src/backend/app/composition/dashboard/activity.js")],
  [import.meta.resolve("../../../../src/backend/app/composition/dashboard/notification-sources.js"), () => import("../../../../src/backend/app/composition/dashboard/notification-sources.js")],
  [import.meta.resolve("../../../../src/backend/app/composition/dashboard/notification-wiring.js"), () => import("../../../../src/backend/app/composition/dashboard/notification-wiring.js")],
  [import.meta.resolve("../../../../src/backend/app/composition/dashboard/queue.js"), () => import("../../../../src/backend/app/composition/dashboard/queue.js")],
  [import.meta.resolve("../../../../src/backend/app/composition/dashboard/run-detail.js"), () => import("../../../../src/backend/app/composition/dashboard/run-detail.js")],
  [import.meta.resolve("../../../../src/backend/app/composition/dashboard/settings.js"), () => import("../../../../src/backend/app/composition/dashboard/settings.js")],
]);
const search = new Map<string, () => Promise<unknown>>([
  [import.meta.resolve("../../../../src/backend/runs/queries/calendar.js"), () => import("../../../../src/backend/runs/queries/calendar.js")],
  [import.meta.resolve("../../../../src/backend/app/composition/dashboard/assistant-failure-patterns.js"), () => import("../../../../src/backend/app/composition/dashboard/assistant-failure-patterns.js")],
  [import.meta.resolve("../../../../src/backend/app/composition/dashboard/shell.js"), () => import("../../../../src/backend/app/composition/dashboard/shell.js")],
]);

runReadLaneWorker(new Map([...navigation, ...search]), { navigation: [...navigation.keys()], search: [...search.keys()] });
