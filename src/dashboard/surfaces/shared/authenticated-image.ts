import { useEffect, useState } from "react";
import type { DashboardClient } from "../../client/index.js";
import { useOptionalDashboardClient } from "../../state/client-context-model.js";

export type AuthenticatedImage = Readonly<{ src: string | undefined; failed: boolean }>;
type Settled = Readonly<{ client: DashboardClient; source: string; attempt: number; signal: AbortSignal; url?: string; failed?: true }>;

const PROTECTED = /^\/(?:api\/v1|artifacts)\//u;

function isProtected(url: URL): boolean {
  return PROTECTED.test(url.pathname) && url.protocol !== "data:" && url.protocol !== "blob:";
}

function currentSettlement(settled: Settled | undefined, client: DashboardClient | undefined, source: string | undefined, attempt: number) {
  if (settled === undefined || settled.client !== client || settled.source !== source || settled.attempt !== attempt || settled.signal.aborted) return undefined;
  return settled;
}

export function useAuthenticatedImage(source: string | undefined, attempt = 0, withheld = false): AuthenticatedImage {
  const client = useOptionalDashboardClient();
  const parsed = source === undefined ? undefined : URL.parse(source, "http://dashboard.invalid");
  const fetched = client !== undefined && parsed !== undefined && parsed !== null && isProtected(parsed);
  const [settled, setSettled] = useState<Settled>();
  const current = currentSettlement(settled, client, source, attempt);
  const waiting = withheld && current === undefined;
  useEffect(() => {
    if (!fetched || waiting || source === undefined) return;
    const controller = new AbortController();
    const binding = { client, source, attempt, signal: controller.signal };
    let held: { release(): void } | undefined;
    client.fetchAuthenticatedResource(source, controller.signal).then(resource => {
      if (controller.signal.aborted) { resource.release(); return; }
      held = resource;
      setSettled({ ...binding, url: resource.url });
    }, () => { if (!controller.signal.aborted) setSettled({ ...binding, failed: true }); });
    return () => { controller.abort(); held?.release(); };
  }, [client, fetched, waiting, source, attempt]);
  if (parsed === null) return { src: undefined, failed: true };
  if (!fetched) return { src: source, failed: false };
  return { src: current?.url, failed: current?.failed === true };
}
