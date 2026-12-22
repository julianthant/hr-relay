/// <reference types="vite/client" />
import { prepareWindowsObserverPolicy } from "./scripts/build/windows-observer-policy.js";
import { defineConfig, searchForWorkspaceRoot } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { resolve } from "node:path";
import { readDashboardBuildStamp, writeDashboardBuildIdentity } from "./src/backend/app/composition/dashboard/build-identity.js";
import { DASHBOARD_BUILD_STAMP_META } from "./src/models/dashboard/environment.js";
import {
  DASHBOARD_FRONTEND_HOST,
  DASHBOARD_FRONTEND_OWNER_PATH,
  DASHBOARD_LAUNCH_NONCE_ENV,
  DashboardLaunchNonceSchema,
} from "./src/backend/transports/http/frontend-owner.js";

prepareWindowsObserverPolicy(import.meta.dirname);

import { seededLaunchFromEnvironment, seededViteCacheDirectory, runtimeBranch } from "./src/backend/app/config/launch-workspace.js";
import { rebuildRuntimeIsolation, runtimeProfile } from "./src/backend/app/config/runtime-isolation.js";
import { SeededLaunchRefusedError } from "./src/models/config/define-runtime-isolation.js";

const seededLaunch = seededLaunchFromEnvironment();
const { backendPort, frontendPort } = seededLaunch ?? rebuildRuntimeIsolation;
const OTHER_LANGUAGE_LABELS = /[\\/]react-(?:aria|stately)[\\/]dist[\\/]private[\\/]intl[\\/].+[\\/](?!en-US)[a-z]{2}-[A-Z]{2}\.mjs$/u;
const BACKEND = `http://127.0.0.1:${backendPort}`;
const ownerNonceInput = process.env[DASHBOARD_LAUNCH_NONCE_ENV];
const ownerNonce = ownerNonceInput === undefined
  ? undefined
  : DashboardLaunchNonceSchema.parse(ownerNonceInput);
if (seededLaunch !== undefined && ownerNonce === undefined) throw new SeededLaunchRefusedError("launch", "requires a dashboard launch nonce");
const seededCache = seededLaunch !== undefined && ownerNonce !== undefined ? seededViteCacheDirectory(ownerNonce) : undefined;

export function dashboardConfig(outDir = resolve(import.meta.dirname, "dist/dashboard"), ref?: string) {
const installedBranch = seededLaunch === undefined && ownerNonce !== undefined && runtimeProfile !== "production"
  ? runtimeBranch?.binding.branch ?? runtimeProfile : undefined;
const buildStamp = readDashboardBuildStamp(import.meta.dirname, ref ?? installedBranch);
return defineConfig({
  root: "src/dashboard",
  ...(seededCache === undefined ? {} : { envDir: false, cacheDir: seededCache }),
  plugins: [{
    name: "hrauto-dashboard-launch-owner",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.method !== "GET" || request.url !== DASHBOARD_FRONTEND_OWNER_PATH) {
          next();
          return;
        }
        if (ownerNonce === undefined) {
          response.statusCode = 404;
          response.end();
          return;
        }
        response.statusCode = 200;
        response.setHeader("content-type", "text/plain; charset=utf-8");
        response.setHeader("cache-control", "no-store");
        response.end(ownerNonce);
      });
    },
  }, {
    name: "hrauto-dashboard-specimen-dev-only",
    apply: "build",
    options: options => ({ ...options, input: resolve(import.meta.dirname, "src/dashboard/index.html") }),
  }, {
    name: "hrauto-dashboard-english-library-labels",
    apply: "build",
    load: id => OTHER_LANGUAGE_LABELS.test(id) ? "export default undefined;" : null,
  }, {
    name: "hrauto-dashboard-build-identity",
    apply: "build",
    closeBundle() {
      writeDashboardBuildIdentity({
        repoRoot: import.meta.dirname,
        distDir: outDir,
      });
    },
  }, {
    name: "hrauto-dashboard-build-stamp",
    transformIndexHtml: () => [{ tag: "meta", injectTo: "head",
      attrs: { name: DASHBOARD_BUILD_STAMP_META, content: JSON.stringify(buildStamp) } }],
  }, react(), tailwindcss()],
  resolve: {
    alias: {
      "@": resolve(import.meta.dirname, "src/dashboard"),
    },
  },
  build: {
    outDir,
    emptyOutDir: true,
    rolldownOptions: {
      input: {
        index: resolve(import.meta.dirname, "src/dashboard/index.html"),
        kit: resolve(import.meta.dirname, "src/dashboard/kit.html"),
      },
    },
    manifest: true,
  },
  server: {
    host: DASHBOARD_FRONTEND_HOST,
    port: frontendPort,
    strictPort: true,
    ...(seededCache === undefined ? {} : { fs: { allow: [searchForWorkspaceRoot(import.meta.dirname), seededCache] } }),
    proxy: {
      "/api": { target: BACKEND, changeOrigin: false },
      "/artifacts": { target: BACKEND, changeOrigin: false },
      "/events": { target: BACKEND, changeOrigin: false },
    },
  },
  preview: {
    port: frontendPort,
    strictPort: true,
  },
});
}

export default dashboardConfig();
