import { useMemo, useSyncExternalStore, type ReactNode } from "react";
import { DASHBOARD_BUILD_STAMP_META, DashboardBuildStampSchema, environmentLabel, type DashboardBuildStamp, type DashboardEnvironment } from "../../models/dashboard/environment.js";
import { readWithDeadline } from "../client/read-deadline.js";
import { DashboardClientError } from "../client/errors.js";
import { FailureNotice } from "../ds/ui.js";
import { failed, loaded, LOADING, type AsyncResource } from "../state/async-resource.js";
import { DashboardAccessContext, useDashboardClient } from "../state/client-context-model.js";
import { ENVIRONMENT_NOTICE_ID, READ_ONLY_REASONS } from "../state/dashboard-access-model.js";

function readBuildStamp(root: ParentNode): DashboardBuildStamp {
  const content = root.querySelector(`meta[name="${DASHBOARD_BUILD_STAMP_META}"]`)?.getAttribute("content");
  return content === undefined || content === null ? {} : DashboardBuildStampSchema.parse(JSON.parse(content));
}

class EnvironmentStore {
  #resource: AsyncResource<DashboardEnvironment> = LOADING;
  #started = false;
  readonly #listeners = new Set<() => void>();
  readonly #read: (signal: AbortSignal) => Promise<DashboardEnvironment>;

  constructor(read: (signal: AbortSignal) => Promise<DashboardEnvironment>) { this.#read = read; }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    if (!this.#started) { this.#started = true; void this.#start(); }
    return () => { this.#listeners.delete(listener); };
  };

  readonly snapshot = (): AsyncResource<DashboardEnvironment> => this.#resource;

  readonly retry = (): void => {
    if (this.#resource.state !== "failed") return;
    this.#settle(LOADING);
    void this.#start();
  };

  async #start(): Promise<void> {
    try { this.#settle(loaded(await readWithDeadline(this.#read, "DASHBOARD_READ_FAILED"))); }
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

function RuntimeLabel({ environment, retry }: { environment: AsyncResource<DashboardEnvironment>; retry: () => void }) {
  if (environment.state === "loading") return null;
  if (environment.state === "failed") {
    return <div id={ENVIRONMENT_NOTICE_ID} className="fixed right-2 bottom-1 z-50 rounded bg-background px-2 [body:has([data-start-failure-cause])_&]:hidden">
      <FailureNotice sentence={READ_ONLY_REASONS.unavailable} action={{ label: "Retry", onClick: retry }} />
    </div>;
  }
  return <small className="pointer-events-none fixed right-2 bottom-1 z-50 rounded bg-background px-1 text-xs text-muted-foreground" aria-label="Runtime profile">
    {environmentLabel(environment.value, readBuildStamp(document))}
  </small>;
}

export function EnvironmentLabel({ children }: { children?: ReactNode }) {
  const client = useDashboardClient();
  const store = useMemo(() => new EnvironmentStore(signal => client.environment(signal)), [client]);
  const environment = useSyncExternalStore(store.subscribe, store.snapshot);
  const access = environment.state === "failed" ? "unavailable" : environment.state === "loading" ? "loading" : "scenario" in environment.value && !("interactive" in environment.value) ? "sample" : "installed";
  return <DashboardAccessContext.Provider value={access}><RuntimeLabel environment={environment} retry={store.retry} />{children}</DashboardAccessContext.Provider>;
}
