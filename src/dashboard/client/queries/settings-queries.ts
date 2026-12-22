import {
NativePathPickerRequestSchema,NativePathPickerResponseSchema,
type NativePathPickerRequest,type NativePathPickerResponse
} from "../../../models/dashboard/native-path-picker.js";
import { EditableSettingsWireSchema, LaunchSettingsWireSchema, type EditableSettingsWire, type LaunchSettingsWire } from "../../../models/dashboard/settings-editor.js";
import { DashboardClientError,httpError,schemaError } from "../errors.js";
import type { DashboardTransport } from "../transport.js";


type SettingsReadOptions = Readonly<{ retry?: boolean; signal?: AbortSignal }>;

export interface SettingsQueries {

  editableSettings(options?: SettingsReadOptions): Promise<EditableSettingsWire>;
  launchSettings(options?: SettingsReadOptions): Promise<LaunchSettingsWire>;
  pickSettingsPath(request: NativePathPickerRequest): Promise<NativePathPickerResponse>;
}

export function createSettingsQueries(transport: DashboardTransport): SettingsQueries { return Object.freeze({

    async editableSettings(options?: SettingsReadOptions): Promise<EditableSettingsWire> {
      try { return EditableSettingsWireSchema.parse(await transport.requestJson("/api/v1/settings/editable", options?.signal === undefined ? undefined : { signal: options.signal }, options)); }
      catch (cause) { throw new DashboardClientError({ kind: "schema", code: "SETTINGS_READ_UNAVAILABLE", message: "GET /api/v1/settings/editable: settings could not be read or verified", cause }); }
    },
    async launchSettings(options?: SettingsReadOptions) {
      const path = "/api/v1/settings/editable?view=launch";
      try { return LaunchSettingsWireSchema.parse(await transport.requestJson(path, options?.signal === undefined ? undefined : { signal: options.signal }, options)); }
      catch (cause) { throw new DashboardClientError({ kind: "schema", code: "SETTINGS_READ_UNAVAILABLE", message: "GET /api/v1/settings/editable: launch settings could not be verified", cause }); }
    },
    async pickSettingsPath(request: NativePathPickerRequest): Promise<NativePathPickerResponse> {
      const parsedRequest = NativePathPickerRequestSchema.parse(request);
      const response = await transport.requestJsonResponse("/api/v1/settings/path-picker", {
        method: "POST", body: JSON.stringify(parsedRequest),
      });
      const parsedResponse = NativePathPickerResponseSchema.safeParse(response.body);
      if (!parsedResponse.success) throw schemaError("POST /api/v1/settings/path-picker", parsedResponse.error);
      const result = parsedResponse.data;
      if (result.field !== parsedRequest.field) throw schemaError("POST /api/v1/settings/path-picker", "selected field differs from request");
      if ((result.state === "unavailable" && response.status !== (result.reason === "busy" ? 409 : 503))
        || (result.state !== "unavailable" && response.status !== 200)) throw httpError(response.status, response.body);
      return result;
    },
}); }
