import { loadRegisteredTaskStores, registryForTaskStores } from "./task-store-loaders.js";

export const TASK_STORES = Object.freeze(await loadRegisteredTaskStores());
export const BROWSER_STORES = Object.freeze(TASK_STORES.filter(store => store.kind === "browser"));

/** Browser-only declaration view consumed by the ref execution-and-sessions coverage guard. */
export const browserStoreRegistry = registryForTaskStores(BROWSER_STORES);

/** The executable task index: browser stores plus workflow/service mini-stores. */
export const taskStoreRegistry = registryForTaskStores(TASK_STORES);
