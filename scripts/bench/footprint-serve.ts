import { BACKEND_BUNDLE } from "../../src/backend/app/host/backend-entry.js";
import { CloneDashboardReadySchema, serveCloneDashboard } from "./clone-dashboard.js";

export { CloneDashboardReadySchema, serveCloneDashboard };

if (BACKEND_BUNDLE) {
  try { await serveCloneDashboard(process.argv[2] ?? ""); }
  catch {
    process.stderr.write("footprint-benchmark-failed\n");
    process.exitCode = 1;
  }
}
