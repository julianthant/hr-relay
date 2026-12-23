export type DashboardAccess = "installed" | "sample" | "unavailable" | "loading";

export const ENVIRONMENT_NOTICE_ID = "dashboard-environment-notice";

export const READ_ONLY_REASONS: Readonly<Record<Exclude<DashboardAccess, "installed">, string>> = Object.freeze({
  sample: "Sample dashboard is read-only.",
  unavailable: "Dashboard environment is unavailable.",
  loading: "Dashboard is still loading.",
});
