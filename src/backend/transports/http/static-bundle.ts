
import { open, realpath, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import type { MiddlewareHandler } from "hono";
import { wireError } from "./routes/failure-status.js";
import { assertDashboardBuildCurrent } from "../../app/composition/dashboard/build-identity.js";

export interface StaticBundle {
  readonly distRoot: string;
}

const CONTENT_TYPES: Readonly<Record<string, string>> = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
});

const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";
const NO_CACHE = "no-cache";

export type StaticBundleRefusal = "malformed-encoding" | "forbidden-character" | "dot-segment" | "outside-bundle";

const RESERVED_PREFIXES: readonly string[] = Object.freeze(["/api", "/events", "/artifacts"]);

function reserved(path: string): boolean {
  return RESERVED_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

export class StaticBundleReadError extends Error {
  constructor(stage: "resolve" | "inspect" | "read", cause: unknown) {
    super(`the static bundle could not ${stage} the requested file`, { cause });
    this.name = "StaticBundleReadError";
  }
}

export type StaticBundleDecision =
  | Readonly<{ kind: "pass-through" }>
  | Readonly<{ kind: "refused"; reason: StaticBundleRefusal }>
  | Readonly<{ kind: "not-found" }>
  | Readonly<{ kind: "file"; relativeSegments: readonly string[]; contentType: string; cacheControl: string }>
  | Readonly<{ kind: "spa-fallback" }>;

export function decideStaticBundlePath(input: Readonly<{ method: string; rawPath: string }>): StaticBundleDecision {
  const method = input.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") return { kind: "pass-through" };
  if (reserved(input.rawPath)) return { kind: "pass-through" };
  let decoded: string;
  try {
    decoded = decodeURIComponent(input.rawPath);
  } catch {
    return { kind: "refused", reason: "malformed-encoding" };
  }
  return decodedBundlePath(decoded);
}

function decodedBundlePath(decoded: string): StaticBundleDecision {
  if (reserved(decoded)) return { kind: "pass-through" };
  if (decoded.includes("\0") || decoded.includes("\\")) return { kind: "refused", reason: "forbidden-character" };
  if (!decoded.startsWith("/")) return { kind: "refused", reason: "outside-bundle" };
  const trimmed = decoded.length > 1 && decoded.endsWith("/") ? decoded.slice(0, -1) : decoded;
  if (trimmed === "/") {
    return { kind: "file", relativeSegments: ["index.html"], contentType: CONTENT_TYPES[".html"] ?? "", cacheControl: NO_CACHE };
  }
  const segments = trimmed.slice(1).split("/");
  for (const segment of segments) {
    if (segment === "" ) return { kind: "refused", reason: "outside-bundle" };
    if (segment === "." || segment === "..") return { kind: "refused", reason: "dot-segment" };
  }
  return bundleFile(segments);
}

function bundleFile(segments: string[]): StaticBundleDecision {
  const last = segments[segments.length - 1] ?? "";
  const extension = extname(last).toLowerCase();
  const underAssets = segments[0] === "assets";
  if (extension === "") {
    return underAssets ? { kind: "not-found" } : { kind: "spa-fallback" };
  }
  const contentType = CONTENT_TYPES[extension];
  if (contentType === undefined) return { kind: "not-found" };
  return {
    kind: "file",
    relativeSegments: segments,
    contentType,
    cacheControl: underAssets ? IMMUTABLE_CACHE : NO_CACHE,
  };
}

function insideBundle(distRoot: string, candidate: string): boolean {
  return candidate === distRoot || candidate.startsWith(distRoot + sep);
}

export async function openStaticBundle(distDir: string, repoRoot: string): Promise<StaticBundle> {
  let distRoot: string;
  try {
    distRoot = await realpath(distDir);
  } catch (error: unknown) {
    if (isNoEntry(error)) throw new Error(`the built dashboard is not at ${distDir}; run \`npm run web:build\` first`, { cause: error });
    throw new Error(`the built dashboard at ${distDir} could not be resolved`, { cause: error });
  }
  const bundle: StaticBundle = Object.freeze({ distRoot });
  const index = await locate(bundle, ["index.html"]);
  if (index.kind === "not-found") throw new Error(`the built dashboard at ${distRoot} has no index.html; run \`npm run web:build\` first`);
  if (index.kind === "outside-bundle") throw new Error(`the built dashboard's index.html at ${distRoot} resolves outside the bundle`);
  assertDashboardBuildCurrent({ distDir, repoRoot });
  return bundle;
}

type Physical =
  | Readonly<{ kind: "file"; path: string; size: number }>
  | Readonly<{ kind: "not-found" }>
  | Readonly<{ kind: "outside-bundle" }>;

async function locate(bundle: StaticBundle, relativeSegments: readonly string[]): Promise<Physical> {
  const lexical = resolve(bundle.distRoot, ...relativeSegments);
  if (!insideBundle(bundle.distRoot, lexical)) return { kind: "outside-bundle" };
  let real: string;
  try {
    real = await realpath(lexical);
  } catch (error: unknown) {
    if (isNoEntry(error) || hasCode(error, "ENAMETOOLONG") || hasCode(error, "ELOOP")) return { kind: "not-found" };
    throw new StaticBundleReadError("resolve", error);
  }
  if (!insideBundle(bundle.distRoot, real)) return { kind: "outside-bundle" };
  let info;
  try {
    info = await stat(real);
  } catch (error: unknown) {
    if (isNoEntry(error)) return { kind: "not-found" };
    throw new StaticBundleReadError("inspect", error);
  }
  if (!info.isFile()) return { kind: "not-found" };
  return { kind: "file", path: real, size: info.size };
}

function hasCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === code;
}

function isNoEntry(error: unknown): boolean {
  return hasCode(error, "ENOENT") || hasCode(error, "ENOTDIR");
}

async function readAll(path: string): Promise<Uint8Array<ArrayBuffer>> {
  let handle;
  try {
    handle = await open(path, "r");
  } catch (error: unknown) {
    throw new StaticBundleReadError("read", error);
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("static bundle path stopped being a regular file between resolution and read");
    const bytes = new Uint8Array(new ArrayBuffer(info.size));
    let offset = 0;
    while (offset < bytes.byteLength) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.byteLength - offset, offset);
      if (bytesRead === 0) throw new Error("static bundle file shrank while being read");
      offset += bytesRead;
    }
    return bytes;
  } catch (error: unknown) {
    throw error instanceof StaticBundleReadError ? error : new StaticBundleReadError("read", error);
  } finally {
    await handle.close();
  }
}

export function staticBundleHandler(bundle: StaticBundle): MiddlewareHandler {
  return async (context, next) => {
    const decision = decideStaticBundlePath({ method: context.req.method, rawPath: context.req.path });
    if (decision.kind === "pass-through" || decision.kind === "not-found") return next();
    if (decision.kind === "refused") {
      return context.json(
        wireError("STATIC_PATH_REFUSED", `the requested path is not a bundle path (${decision.reason})`, false),
        400,
      );
    }
    const target = decision.kind === "spa-fallback"
      ? { relativeSegments: ["index.html"], contentType: CONTENT_TYPES[".html"] ?? "", cacheControl: NO_CACHE }
      : decision;
    const physical = await locate(bundle, target.relativeSegments);
    if (physical.kind === "outside-bundle") {
      return context.json(wireError("STATIC_PATH_REFUSED", "the requested path is not a bundle path (outside-bundle)", false), 400);
    }
    if (physical.kind === "not-found") return next();
    const headers = (length: number) => ({
      "content-type": target.contentType,
      "content-length": String(length),
      "cache-control": target.cacheControl,
      "x-content-type-options": "nosniff",
    });
    if (context.req.method.toUpperCase() === "HEAD") return new Response(null, { status: 200, headers: headers(physical.size) });
    const bytes = await readAll(physical.path);
    return new Response(bytes, { status: 200, headers: headers(bytes.byteLength) });
  };
}
