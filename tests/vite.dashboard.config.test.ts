import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it, vi } from "vitest";
import { z } from "zod";
import { DASHBOARD_BUILD_STAMP_META, DashboardBuildStampSchema } from "../src/models/dashboard/environment.js";
import dashboardConfig from "../vite.dashboard.config.js";
import {
  DASHBOARD_FRONTEND_HOST,
  DASHBOARD_FRONTEND_OWNER_PATH,
  DASHBOARD_LAUNCH_NONCE_ENV,
} from "../src/models/dashboard/dashboard-frontend-owner.js";

const NONCE = "a".repeat(64);

type MiddlewareHandler = (
  request: { method?: string; url?: string },
  response: RecordingResponse,
  next: () => void,
) => void;

interface RecordingResponse {
  statusCode: number;
  setHeader(name: string, value: string): void;
  end(body?: string): void;
  readonly headers: Map<string, string>;
  readonly ended: string[];
}

function recordingResponse(): RecordingResponse {
  const headers = new Map<string, string>();
  const ended: string[] = [];
  return {
    statusCode: 0,
    headers,
    ended,
    setHeader(name: string, value: string): void {
      headers.set(name.toLowerCase(), value);
    },
    end(body?: string): void {
      ended.push(body ?? "");
    },
  };
}


async function loadOwnerMiddleware(
  environment: Readonly<Record<string, string | undefined>>,
): Promise<MiddlewareHandler> {
  vi.resetModules();
  vi.unstubAllEnvs();
  for (const [key, value] of Object.entries(environment)) {
    if (value === undefined) vi.stubEnv(key, undefined);
    else vi.stubEnv(key, value);
  }
  const module: { default: unknown } = await import("../vite.dashboard.config.js");
  const config = module.default as {
    plugins?: readonly { name?: string; configureServer?: (server: unknown) => void }[];
  };
  const plugin = config.plugins?.find((candidate) => candidate.name === "hrauto-dashboard-launch-owner");
  assert(plugin !== undefined, "the launch-owner plugin is not registered");
  assert(plugin.configureServer !== undefined, "the launch-owner plugin installs no dev middleware");

  const handlers: MiddlewareHandler[] = [];
  plugin.configureServer({
    middlewares: {
      use: (handler: MiddlewareHandler): void => {
        handlers.push(handler);
      },
    },
  });
  assert.equal(handlers.length, 1);
  return handlers[0];
}

describe("the dashboard dev server's launch-owner middleware", () => {
  it("publishes the launcher's nonce as an uncacheable plain-text body", async () => {
    const handle = await loadOwnerMiddleware({ [DASHBOARD_LAUNCH_NONCE_ENV]: NONCE });
    const response = recordingResponse();
    let nexts = 0;
    handle({ method: "GET", url: DASHBOARD_FRONTEND_OWNER_PATH }, response, () => {
      nexts += 1;
    });

    assert.equal(nexts, 0);
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.ended, [NONCE]);
    assert.equal(response.headers.get("content-type"), "text/plain; charset=utf-8");

    assert.equal(response.headers.get("cache-control"), "no-store");
  });

  it("answers 404 with NO body when this process carries no launch nonce", async () => {
    const handle = await loadOwnerMiddleware({ [DASHBOARD_LAUNCH_NONCE_ENV]: undefined });
    const response = recordingResponse();
    let nexts = 0;
    handle({ method: "GET", url: DASHBOARD_FRONTEND_OWNER_PATH }, response, () => {
      nexts += 1;
    });

    assert.equal(nexts, 0);
    assert.equal(response.statusCode, 404);
    // An empty body, and no headers: a dev server somebody started by hand
    // publishes NOTHING an occupant check could read as ownership.
    assert.deepEqual(response.ended, [""]);
    assert.equal(response.headers.size, 0);
  });

  it("refuses to load at all when the environment carries a malformed nonce", async () => {
    // The nonce is parsed at module load, so a truncated or non-hex value fails
    // the config itself rather than becoming a value this path would publish.
    await assert.rejects(
      loadOwnerMiddleware({ [DASHBOARD_LAUNCH_NONCE_ENV]: "not-a-nonce" }),
      { name: "ZodError" },
    );
  });

  it("passes an unrelated path through untouched", async () => {
    const handle = await loadOwnerMiddleware({ [DASHBOARD_LAUNCH_NONCE_ENV]: NONCE });
    const response = recordingResponse();
    let nexts = 0;
    handle({ method: "GET", url: "/index.html" }, response, () => {
      nexts += 1;
    });

    assert.equal(nexts, 1);
    assert.deepEqual(response.ended, []);
    assert.equal(response.statusCode, 0);
    assert.equal(response.headers.size, 0);
  });

  it("passes an unrelated METHOD on the owner path through untouched", async () => {
    const handle = await loadOwnerMiddleware({ [DASHBOARD_LAUNCH_NONCE_ENV]: NONCE });
    const response = recordingResponse();
    let nexts = 0;
    handle({ method: "POST", url: DASHBOARD_FRONTEND_OWNER_PATH }, response, () => {
      nexts += 1;
    });

    assert.equal(nexts, 1);
    assert.deepEqual(response.ended, []);
    assert.equal(response.statusCode, 0);
  });
});

describe("the dashboard development proxy", () => {
  it.each([["staging", 3941, 5175], ["development", 3940, 5176]] as const)(
    "serves %s on its own port and sends every proxy to the same profile", async (profile, backendPort, frontendPort) => {
      vi.resetModules();
      vi.stubEnv("RELAY_RUNTIME_PROFILE", profile);
      try {
        const { default: config } = await import("../vite.dashboard.config.js");
        assert.equal(config.server?.port, frontendPort);
        assert.equal(config.preview?.port, frontendPort);
        assert.deepEqual(config.server?.proxy, Object.fromEntries(["/api", "/artifacts", "/events"].map(path =>
          [path, { target: `http://127.0.0.1:${backendPort}`, changeOrigin: false }])));
      } finally { vi.unstubAllEnvs(); vi.resetModules(); }
    },
  );

  it("forwards every browser-reachable BFF surface, including artifact bytes", () => {
    const proxy = dashboardConfig.server?.proxy;
    assert(proxy !== undefined && !Array.isArray(proxy));
    assert.deepEqual(Object.keys(proxy).sort(), ["/api", "/artifacts", "/events"]);

    const expected = { target: "http://127.0.0.1:3938", changeOrigin: false };
    assert.deepEqual(proxy["/api"], expected);
    assert.deepEqual(proxy["/artifacts"], expected);
    assert.deepEqual(proxy["/events"], expected);
  });
});

describe("the dashboard development server bind", () => {
  it("binds the host the frontend owner probe fetches, so a ::1-first localhost cannot hide it", () => {
    assert.equal(DASHBOARD_FRONTEND_HOST, "127.0.0.1");
    assert.equal(dashboardConfig.server?.host, DASHBOARD_FRONTEND_HOST);
    assert.equal(dashboardConfig.server?.strictPort, true);
  });
});

describe("the dashboard build stamp", () => {
  it("injects the forwarded ref and the checkout's short commit as the build stamp meta", async () => {
    vi.resetModules();
    vi.unstubAllEnvs();
    const module: { dashboardConfig: (outDir?: string, ref?: string) => unknown } = await import("../vite.dashboard.config.js");
    const config = module.dashboardConfig(undefined, "origin/review") as { plugins?: readonly { name?: string; transformIndexHtml?: () => unknown }[] };
    const plugin = config.plugins?.find(candidate => candidate.name === "hrauto-dashboard-build-stamp");
    assert(plugin?.transformIndexHtml !== undefined, "the build-stamp plugin is not registered");
    const [tag] = z.array(z.strictObject({ tag: z.literal("meta"), injectTo: z.literal("head"),
      attrs: z.strictObject({ name: z.literal(DASHBOARD_BUILD_STAMP_META), content: z.string() }) })).length(1).parse(plugin.transformIndexHtml());
    const stamp = DashboardBuildStampSchema.parse(JSON.parse(tag.attrs.content));
    assert.equal(stamp.branch, "origin/review");
    assert.match(stamp.commit ?? "", /^[0-9a-f]{7,40}$/u);
  });
});

describe("the dashboard's library labels", () => {
  it.each(["react-aria", "react-stately"])("builds only the English labels of %s", name => {
    const config = dashboardConfig as { plugins?: readonly { name?: string; load?: (id: string) => string | null }[] };
    const load = config.plugins?.find(candidate => candidate.name === "hrauto-dashboard-english-library-labels")?.load;
    assert(load !== undefined, "the library-label plugin is not registered");
    const folder = join(import.meta.dirname, "../node_modules", name, "dist/private/intl/datepicker");
    const languages = readdirSync(folder).filter(file => file.endsWith(".mjs"));
    assert.ok(languages.length > 1);
    assert.deepEqual(languages.filter(file => load(join(folder, file)) === null), ["en-US.mjs"]);
    assert.equal(load(join(folder, "fr-FR.mjs")), "export default undefined;");
    assert.equal(load(join(import.meta.dirname, "../src/dashboard/fr-FR.mjs")), null);
  });
});
