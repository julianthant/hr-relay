import { dashboardStopCauses } from "../../../../src/backend/app/bootstrap/process-crash.js";

export function dashboardStopOrigins(error: unknown) {
  return dashboardStopCauses(error).map(cause => cause.origin).filter(origin => /^[a-z0-9-]+$/u.test(origin));
}
