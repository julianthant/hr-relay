import type { MiddlewareHandler } from "hono";
import { PublicProfileStateSchema } from "../../../../models/profiles/public-profile.js";

export function validLoopback(request: Request, backendPort: number, frontendPort?: number) {
  const host = request.headers.get("host");
  if (host === null || !URL.canParse(`http://${host}`)) return false;
  const url = new URL(`http://${host}`);
  const port = Number(url.port || 80);
  return (url.hostname === "127.0.0.1" || url.hostname === "localhost") && (port === backendPort || port === frontendPort)
    && url.pathname === "/" && url.search === "" && url.hash === "" && url.username === "" && url.password === ""
    && (request.headers.get("origin") === null || request.headers.get("origin") === url.origin);
}

export function localRequestIngress(loopback: (request: Request) => boolean): MiddlewareHandler {
  return async (c, next) => {
    if (!loopback(c.req.raw)) return c.json(PublicProfileStateSchema.parse({ state: "refused", code: "PROFILE_SESSION_STALE" }), 403);
    return next();
  };
}
