/// <reference types="vite/client" />
import { prepareWindowsObserverPolicy } from "./scripts/build/windows-observer-policy.js";
/** Development proxies keep the typed client on the BFF's same origin. */
import { defineConfig, searchForWorkspaceRoot } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { resolve } from "node:path";
import { writeDashboardBuildIdentity } from "./src/backend/app/composition/dashboard/build-identity.js";
import {
  DASHBOARD_FRONTEND_HOST,
  DASHBOARD_FRONTEND_OWNER_PATH,
  DASHBOARD_LAUNCH_NONCE_ENV,
  DashboardLaunchNonceSchema,
} from "./src/backend/transports/http/frontend-owner.js";

prepareWindowsObserverPolicy(import.meta.dirname);

import { previewRuntimeFromEnvironment, previewViteCacheDirectory } from "./src/backend/app/config/launch-workspace.js";
import { rebuildRuntimeIsolation } from "./src/backend/app/config/runtime-isolation.js";
import { PreviewRuntimeRefusedError } from "./src/models/config/define-runtime-isolation.js";

const previewRuntime = previewRuntimeFromEnvironment();
const { backendPort, frontendPort } = previewRuntime ?? rebuildRuntimeIsolation;
const BACKEND = `http://127.0.0.1:${backendPort}`;
const ownerNonceInput = process.env[DASHBOARD_LAUNCH_NONCE_ENV];
const ownerNonce = ownerNonceInput === undefined
  ? undefined
  : DashboardLaunchNonceSchema.parse(ownerNonceInput);
if (previewRuntime !== undefined && ownerNonce === undefined) throw new PreviewRuntimeRefusedError("launch", "requires a dashboard launch nonce");
const previewCache = previewRuntime !== undefined && ownerNonce !== undefined ? previewViteCacheDirectory(ownerNonce) : undefined;

export function dashboardConfig(outDir = resolve(import.meta.dirname, "dist/dashboard")) {
return defineConfig({
  root: "src/dashboard",
  // A preview reads no environment files.
  ...(previewCache === undefined ? {} : { envDir: false, cacheDir: previewCache }),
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
    name: "hrauto-dashboard-build-identity",
    apply: "build",
    closeBundle() {
      writeDashboardBuildIdentity({
        repoRoot: import.meta.dirname,
        distDir: outDir,
      });
    },
  }, react(), tailwindcss()],
  resolve: {
    alias: {
      "@": resolve(import.meta.dirname, "src/dashboard"),
    },
  },
  build: {
    outDir,
    emptyOutDir: true,
    // Build the dashboard and design-system specimen together.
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
    ...(previewCache === undefined ? {} : { fs: { allow: [searchForWorkspaceRoot(import.meta.dirname), previewCache] } }),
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
