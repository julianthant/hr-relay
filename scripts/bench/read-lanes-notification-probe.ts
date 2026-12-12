import { registerHooks } from "node:module";
import { BroadcastChannel, isMainThread } from "node:worker_threads";
import { systemClock } from "../../src/rules/time/clock.js";

const channel = `relay-g4-notifications-${String(process.pid)}`;
const symbol = "relay.g4.refresh";

export function instrumentModelLaunch(source: string) {
  const launch = /execArgv:\s*workerExecArgv\(\)/u;
  if (source.split(launch).length !== 2) throw new Error("read-lanes-g4-model-launch-seam-changed");
  return source.replace(launch, `execArgv: [...workerExecArgv(), ...(lane.name === "model" ? ["--import", ${JSON.stringify(import.meta.url)}] : [])]`);
}

export function instrumentNotificationRefresh(source: string) {
  const cached = /if\s*\(index\.sources\s*!==\s*(?:void 0|undefined)\)\s*return index\.sources;/u;
  const render = /index\.sources\s*=\s*(projectCandidates\([^;]+\));/u;
  if (source.split(cached).length !== 2 || !render.test(source)) throw new Error("read-lanes-g4-refresh-seam-changed");
  return source.replace(cached, "").replace(render, `index.sources = globalThis[Symbol.for("${symbol}")](() => $1);`);
}

export function notificationProbeChannel() {
  return new BroadcastChannel(channel);
}

if (!isMainThread && process.execArgv.includes(import.meta.url)) {
  const events = notificationProbeChannel();
  events.unref();
  Object.defineProperty(globalThis, Symbol.for(symbol), { value: (refresh: () => unknown) => {
    const start = systemClock.nowMs();
    try {
      const result = refresh();
      events.postMessage({ start, end: systemClock.nowMs(), cached: false });
      return result;
    } catch (error) {
      events.postMessage("failed");
      throw error;
    }
  } });
  const view = new URL("../../src/backend/runs/projections/read-model/notification-view.ts", import.meta.url).href;
  registerHooks({ load(url, context, next) {
    const loaded = next(url, context);
    if (url !== view) return loaded;
    if (typeof loaded.source !== "string") throw new Error("read-lanes-g4-refresh-source-refused");
    return { ...loaded, source: instrumentNotificationRefresh(loaded.source) };
  } });
}
