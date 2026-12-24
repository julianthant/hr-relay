import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build, type Rolldown } from "vite";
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
    assert.deepEqual(response.ended, [""]);
    assert.equal(response.headers.size, 0);
  });

  it("refuses to load at all when the environment carries a malformed nonce", async () => {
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

const MODEL_SOURCE = `
import { seal } from "../lib/seal.js";
export const USED = seal({ label: "read by the page" });
export const UNUSED = seal({ label: "never read by the page" });
export let CHANGING = seal({ label: "changing value" });
export const { label: DESTRUCTURED } = seal({ label: "destructured value" });
seal({ label: "standalone statement" });
export function admit(total: number): number {
  seal({ label: "check inside a function" });
  return total;
}
`;

const RULE_SOURCE = `
import { seal } from "../lib/seal.js";
export const LIMIT = seal({ label: "rule read by the page" });
export const UNUSED_LIMIT = seal({ label: "rule never read by the page" });
`;

const LIBRARY_SOURCE = `
export const LIBRARY = seal({ label: "outside the models" });
export function seal<Value>(value: Value): Value {
  Reflect.set(globalThis, "sealed", value);
  return value;
}
`;

const PAGE_SOURCE = `
import { USED, admit } from "./models/totals.js";
import { LIMIT } from "./rules/limits.js";
document.title = USED.label + LIMIT.label + admit(1);
`;

async function builtPage(root: string): Promise<string> {
  const plugin = dashboardConfig.plugins?.find(candidate => candidate !== null && typeof candidate === "object" && "name" in candidate
    && candidate.name === "hrauto-dashboard-drop-unused-model-constants");
  assert(plugin, "the dashboard build does not drop unused model constants");
  await mkdir(join(root, "src/models"), { recursive: true });
  await mkdir(join(root, "src/rules"));
  await mkdir(join(root, "src/lib"));
  await writeFile(join(root, "src/models/totals.ts"), MODEL_SOURCE);
  await writeFile(join(root, "src/rules/limits.ts"), RULE_SOURCE);
  await writeFile(join(root, "src/lib/seal.ts"), LIBRARY_SOURCE);
  await writeFile(join(root, "src/page.ts"), PAGE_SOURCE);
  const result = await build({
    root, configFile: false, envDir: false, logLevel: "silent", plugins: [plugin],
    build: { write: false, rolldownOptions: { input: join(root, "src/page.ts") } },
  }) as Rolldown.RolldownOutput;
  return result.output.map(file => file.type === "chunk" ? file.code : "").join("\n");
}

describe("the dashboard build's unused model constants", () => {
  it("leaves out only the plain model and rule constants the page never reads", async () => {
    const root = await mkdtemp(join(tmpdir(), "dashboard-unused-models-"));
    try {
      const script = await builtPage(root);
      const kept = ["read by the page", "never read by the page", "changing value", "destructured value", "standalone statement", "check inside a function",
        "rule read by the page", "rule never read by the page", "outside the models"]
        .filter(label => script.includes(`\`${label}\``) || script.includes(`"${label}"`));
      assert.deepEqual(kept, ["read by the page", "changing value", "destructured value", "standalone statement", "check inside a function",
        "rule read by the page", "outside the models"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
