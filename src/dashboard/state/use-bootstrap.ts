import { useEffect, useMemo, useState } from "react";
import type { FrontendBootstrapWire } from "../../models/dashboard/bootstrap.js";
import { observeAsyncResource, LOADING, type AsyncResource } from "./async-resource.js";
import { useDashboardClient } from "./client-context-model.js";
import { readWithDeadline, STARTUP_READ_DEADLINE_MS } from "../client/read-deadline.js";

export { STARTUP_READ_DEADLINE_MS };

export function useBootstrap(authority: unknown = true, enabled = true): AsyncResource<FrontendBootstrapWire> {
  const client = useDashboardClient();
  const request = useMemo(() => ({ client, authority, enabled }), [client, authority, enabled]);
  const [result, setResult] = useState<{ request: typeof request; resource: AsyncResource<FrontendBootstrapWire> }>();

  useEffect(() => {
    if (!enabled) return;
    const owner = new AbortController();
    const read = () => readWithDeadline(signal => client.bootstrap(AbortSignal.any([signal, owner.signal])), "DASHBOARD_READ_FAILED", STARTUP_READ_DEADLINE_MS);
    const stop = observeAsyncResource(read, resource => setResult({ request, resource }));
    return () => {
      stop();
      owner.abort();
    };
  }, [client, request, enabled]);

  return result?.request === request ? result.resource : LOADING;
}
