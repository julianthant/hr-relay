import { useEffect, useMemo, useState } from "react";
import type { FrontendBootstrapWire } from "../../models/dashboard/bootstrap.js";
import { observeAsyncResource, LOADING, type AsyncResource } from "./async-resource.js";
import { useDashboardClient } from "./client-context-model.js";
import { readWithDeadline } from "../client/read-deadline.js";

export const STARTUP_READ_DEADLINE_MS = 20_000;

export function useBootstrap(authority: unknown = true, enabled = true) {
  const client = useDashboardClient();
  const request = useMemo(() => ({ client, authority, enabled }), [client, authority, enabled]);
  const [result, setResult] = useState<{ request: typeof request; resource: AsyncResource<FrontendBootstrapWire>; releasePrestart: () => void }>();

  useEffect(() => {
    if (!enabled) return;
    const owner = new AbortController();
    const releasePrestart = () => owner.abort();
    const stop = observeAsyncResource(
      () => readWithDeadline(signal => client.bootstrap(AbortSignal.any([signal, owner.signal])), "DASHBOARD_READ_FAILED", STARTUP_READ_DEADLINE_MS, owner.signal),
      resource => setResult({ request, resource, releasePrestart }),
    );
    return () => {
      stop();
      releasePrestart();
    };
  }, [client, request, enabled]);

  const current = result?.request === request ? result : undefined;
  return { resource: current?.resource ?? LOADING, releasePrestart: current?.resource.state === "loaded" ? current.releasePrestart : undefined };
}
