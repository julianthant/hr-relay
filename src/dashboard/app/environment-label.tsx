import { useMemo, useSyncExternalStore } from "react";
import { DASHBOARD_BUILD_STAMP_META, DashboardBuildStampSchema, environmentLabel, type DashboardBuildStamp, type DashboardEnvironment } from "../../models/dashboard/environment.js";
import { DashboardClientError } from "../client/errors.js";
import { FailureNotice } from "../ds/ui.js";
import { failed, loaded, LOADING, type AsyncResource } from "../state/async-resource.js";
import { useDashboardClient } from "../state/client-context-model.js";

function readBuildStamp(root: ParentNode): DashboardBuildStamp {
  const content = root.querySelector(`meta[name="${DASHBOARD_BUILD_STAMP_META}"]`)?.getAttribute("content");
  return content === undefined || content === null ? {} : DashboardBuildStampSchema.parse(JSON.parse(content));
}

class EnvironmentStore {
  #resource: AsyncResource<DashboardEnvironment> = LOADING;
  #started = false;
  readonly #listeners = new Set<() => void>();
  readonly #read: () => Promise<DashboardEnvironment>;

  constructor(read: () => Promise<DashboardEnvironment>) { this.#read = read; }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    if (!this.#started) { this.#started = true; void this.#start(); }
    return () => { this.#listeners.delete(listener); };
  };

  readonly snapshot = (): AsyncResource<DashboardEnvironment> => this.#resource;

  async #start(): Promise<void> {
    try { this.#settle(loaded(await this.#read())); }
    catch (error) {
      if (!(error instanceof DashboardClientError)) throw error;
      this.#settle(failed(error));
    }
  }

  #settle(next: AsyncResource<DashboardEnvironment>): void {
    this.#resource = next;
    for (const listener of this.#listeners) listener();
  }
}

export function EnvironmentLabel() {
  const client = useDashboardClient();
  const store = useMemo(() => new EnvironmentStore(() => client.environment()), [client]);
  const environment = useSyncExternalStore(store.subscribe, store.snapshot);
  if (environment.state === "loading") return null;
  if (environment.state === "failed") {
    return <FailureNotice className="fixed right-2 bottom-1 z-50" sentence="Couldn't read which environment is open." />;
  }
  return <small className="pointer-events-none fixed right-2 bottom-1 z-50 rounded bg-background px-1 text-xs text-muted-foreground" aria-label="Runtime profile">
    {environmentLabel(environment.value, readBuildStamp(document))}
  </small>;
}
