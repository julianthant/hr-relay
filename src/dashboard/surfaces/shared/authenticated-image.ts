import { useEffect, useMemo, useState } from "react";
import { useOptionalDashboardClient } from "../../state/client-context-model.js";

export type AuthenticatedImage = Readonly<{ src: string | undefined; failed: boolean }>;

const PROTECTED = /^\/(?:api\/v1|artifacts)\//u;

function isProtected(url: URL): boolean {
  return PROTECTED.test(url.pathname) && url.protocol !== "data:" && url.protocol !== "blob:";
}

export function useAuthenticatedImage(source: string | undefined, attempt = 0, withheld = false): AuthenticatedImage {
  const client = useOptionalDashboardClient();
  const request = useMemo(() => {
    const parsed = source === undefined ? undefined : URL.parse(source, "http://dashboard.invalid");
    const owner = parsed && isProtected(parsed) ? client : undefined;
    const initial = { src: parsed && !owner ? source : undefined, failed: parsed === null };
    return { owner, source, attempt, initial };
  }, [client, source, attempt]);
  const [settled, setSettled] = useState<{ request: typeof request; image: AuthenticatedImage }>();
  const waiting = withheld && settled?.request !== request;
  useEffect(() => {
    if (waiting || !request.owner || request.source === undefined) return;
    const controller = new AbortController();
    let held: { release(): void } | undefined;
    request.owner.fetchAuthenticatedResource(request.source, controller.signal).then(resource => {
      if (controller.signal.aborted) { resource.release(); return; }
      held = resource;
      setSettled({ request, image: { src: resource.url, failed: false } });
    }, () => { if (!controller.signal.aborted) setSettled({ request, image: { src: undefined, failed: true } }); });
    return () => { controller.abort(); held?.release(); };
  }, [request, waiting]);
  return settled?.request === request ? settled.image : request.initial;
}
