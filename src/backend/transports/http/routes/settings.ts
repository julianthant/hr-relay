import { buildLaunchSettings, buildSettingsEditor } from "../../../runs/queries/settings-editor.js";
import { NativePathPickerRequestSchema,NativePathPickerResponseSchema } from "../../../../models/dashboard/native-path-picker.js";
import { InvalidNativePickerHintError } from "../native-path-picker.js";
import type { DashboardApp } from "./api-types.js";
import { wireError } from "./failure-status.js";
import type { SettingsRouteDeps } from "./settings-types.js";

export function registerSettingsRoutes(app: DashboardApp, deps: SettingsRouteDeps): void {
  app.get("/api/v1/settings/editable", async (c) => {
    if (c.req.query("view") === "launch") {
      return c.json(deps.settingsLane === undefined
        ? buildLaunchSettings(deps.settingsEditor) : await deps.settingsLane.launchSettings());
    }
    return c.json(deps.settingsLane === undefined
      ? buildSettingsEditor(deps.settingsEditor) : await deps.settingsLane.editable());
  });

  app.post("/api/v1/settings/path-picker", async (c) => {
    const request = NativePathPickerRequestSchema.parse(await c.req.json());
    if (deps.nativePathPicker === undefined) return c.json(NativePathPickerResponseSchema.parse({ state: "unavailable",
      field: request.field, reason: "dialog-failed" }), 503);
    try {
      const response = NativePathPickerResponseSchema.parse(await deps.nativePathPicker.pick(request, c.req.raw.signal));
      return c.json(response, response.state === "unavailable" ? response.reason === "busy" ? 409 : 503 : 200);
    } catch (error) {
      if (error instanceof InvalidNativePickerHintError) return c.json(wireError("NATIVE_PATH_HINT_INVALID", error.message, false), 400);
      throw error;
    }
  });
}
