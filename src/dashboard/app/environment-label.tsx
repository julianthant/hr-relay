import { useEffect, useState } from "react";
import { DASHBOARD_BUILD_STAMP_META, DashboardBuildStampSchema, environmentLabel, type DashboardBuildStamp, type DashboardEnvironment } from "../../models/dashboard/environment.js";
import { FailureNotice } from "../ds/ui.js";
import { LOADING, observeAsyncResource, type AsyncResource } from "../state/async-resource.js";
import { useDashboardClient } from "../state/client-context.js";

function readBuildStamp(root: ParentNode): DashboardBuildStamp {
  const content = root.querySelector(`meta[name="${DASHBOARD_BUILD_STAMP_META}"]`)?.getAttribute("content");
  return content === undefined || content === null ? {} : DashboardBuildStampSchema.parse(JSON.parse(content));
}

export function EnvironmentLabel() {
  const client = useDashboardClient();
  const [environment, setEnvironment] = useState<AsyncResource<DashboardEnvironment>>(LOADING);
  useEffect(() => observeAsyncResource(() => client.environment(), setEnvironment), [client]);
  if (environment.state === "loading") return null;
  if (environment.state === "failed") {
    return <FailureNotice className="fixed right-2 bottom-1 z-50" sentence="Couldn't read which environment is open." />;
  }
  return <small className="pointer-events-none fixed right-2 bottom-1 z-50 rounded bg-background px-1 text-xs text-muted-foreground" aria-label="Runtime profile">
    {environmentLabel(environment.value, readBuildStamp(document))}
  </small>;
}
