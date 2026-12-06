import { createDashboardApp } from "../../../../../src/backend/transports/http/routes/api.js";
import { DashboardEnvironmentSchema } from "../../../../../src/models/dashboard/environment.js";
import { createSeededServicesSetup } from "../profiles/seeded-services-setup.js";

export const {
  composeSeededServices
} = createSeededServicesSetup( {
  createFixtureDashboardApp: (before, after) => {
    const app = createDashboardApp({ ...before, ...after });
    app.get("/api/v1/environment", c => c.json(DashboardEnvironmentSchema.parse({ kind: "installed", profile: "development" })));
    return app;
  }
});
