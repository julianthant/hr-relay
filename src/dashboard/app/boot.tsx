import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createDashboardClient } from "../client/index.js";
import { DashboardClientError, DashboardReportDeliveryError } from "../client/errors.js";
import { serializeErrorCauses } from "../../models/failures/error-origins.js";
import { RunIdSchema } from "../../rules/identity/ids.js";
import { DashboardClientProvider } from "../state/client-context.js";
import { DashboardApp } from "./dashboard-app.js";
import { EnvironmentLabel } from "./environment-label.js";
import { activeTakeover, parseRoute, shellViewOf } from "./navigation/url-state.js";
import { resolveDateSelection } from "./navigation/date-state-model.js";
import { systemClock } from "../../rules/time/clock.js";
import { inMacWindow, MacWindowContext } from "../surfaces/shell/mac-window-model.js";
import "../surfaces/shell/mac-window.css";
import "./index.css";

const container = document.getElementById("root");
if (container === null) {
  throw new Error("the dashboard bundle requires a #root element; index.html did not provide one");
}

const client = createDashboardClient({ baseUrl: window.location.origin,
  surface: () => shellViewOf(activeTakeover(parseRoute(window.location.search))),
  runId: () => {
    const route = parseRoute(window.location.search);
    if (activeTakeover(route) !== "none") return undefined;
    const parsed = RunIdSchema.safeParse(route.run);
    return parsed.success ? parsed.data : undefined;
  },
  prestartDay: () => {
    const route = parseRoute(window.location.search);
    const selection = resolveDateSelection(route.day, systemClock.todayLocal());
    return route.run === undefined && selection.state === "valid" ? selection.day : undefined;
  } });

const clientId = crypto.randomUUID();
const report = (error: unknown) => {
  const classification = error instanceof DashboardClientError
    ? new DashboardClientError({ kind: error.kind, code: error.code, message: "" })
    : undefined;
  const [{ code, reason, name }] = serializeErrorCauses(classification);
  void client.reportError({ reportId: crypto.randomUUID(), clientId, release: "dashboard", route: "/", surface: "app",
    code, reason, message: name })
    .catch(() => {
      window.reportError(new DashboardReportDeliveryError());
    });
};
const resizeObserverLoopDeferral = (event: ErrorEvent) => event.error === null && event.message.startsWith("ResizeObserver loop");
const onError = (event: ErrorEvent) => {
  if (event.error instanceof DashboardReportDeliveryError || resizeObserverLoopDeferral(event)) return;
  report(event.error);
};
const onRejection = (event: PromiseRejectionEvent) => report(event.reason);
window.addEventListener("error", onError);
window.addEventListener("unhandledrejection", onRejection);
const disposeErrorReports = () => {
  window.removeEventListener("pagehide", onPageHide);
  window.removeEventListener("error", onError);
  window.removeEventListener("unhandledrejection", onRejection);
};
const onPageHide = (event: PageTransitionEvent) => {
  if (!event.persisted) { disposeErrorReports(); }
};
window.addEventListener("pagehide", onPageHide);
const hot = (import.meta as ImportMeta & { hot?: { dispose(callback: () => void): void } }).hot;
hot?.dispose(() => { disposeErrorReports(); });

createRoot(container).render(
  <StrictMode>
    <DashboardClientProvider client={client}>
      <MacWindowContext.Provider value={inMacWindow(navigator.userAgent)}>
        <EnvironmentLabel><DashboardApp /></EnvironmentLabel>
      </MacWindowContext.Provider>
    </DashboardClientProvider>
  </StrictMode>,
);
