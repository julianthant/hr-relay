import { ApplicationLifecycleSchema, QuitCheckSchema, type ApplicationLifecycle, type QuitCheck } from "../../../models/dashboard/application-lifecycle.js";
import { CalendarQuerySchema, CalendarWireSchema, type CalendarQuery, type CalendarWire } from "../../../models/dashboard/calendar.js";
import { protocolError } from "../errors.js";
import type { FrontendBootstrapWire } from "../../../models/dashboard/bootstrap.js";
import { DashboardEnvironmentSchema, type DashboardEnvironment } from "../../../models/dashboard/environment.js";
import {
CrossDateSearchPageSchema,
CrossDateSearchQuerySchema,
type CrossDateSearchPage,
type CrossDateSearchQueryInput,
} from "../../../models/dashboard/search.js";
import { parseBootstrapInChunks } from "./bootstrap-parse.js";
import { parseOrThrow } from "./query-parse.js";
import type { DashboardTransport } from "../transport.js";


export interface ShellQueries {
  applicationLifecycle(signal?: AbortSignal): Promise<ApplicationLifecycle>;

  quitCheck(signal?: AbortSignal): Promise<QuitCheck>;

  calendar(query: CalendarQuery): Promise<CalendarWire>;

  bootstrap(signal?: AbortSignal): Promise<FrontendBootstrapWire>;

  environment(signal?: AbortSignal): Promise<DashboardEnvironment>;

  searchRuns(query: CrossDateSearchQueryInput, signal?: AbortSignal): Promise<CrossDateSearchPage>;
}

export function createShellQueries(transport: DashboardTransport): ShellQueries { return Object.freeze({
    async applicationLifecycle(signal?: AbortSignal) {
      return parseOrThrow(ApplicationLifecycleSchema, "GET /api/v1/application-lifecycle", await (signal === undefined
        ? transport.requestJson("/api/v1/application-lifecycle") : transport.requestJson("/api/v1/application-lifecycle", { signal })));
    },

    async quitCheck(signal?: AbortSignal) { return parseOrThrow(QuitCheckSchema, "GET /api/v1/application-lifecycle", await transport.requestJson("/api/v1/application-lifecycle?quit=1", { signal })); },

    async calendar(input: CalendarQuery): Promise<CalendarWire> {
      const query = CalendarQuerySchema.parse(input);
      const path = `/api/v1/calendar?${new URLSearchParams(query).toString()}`;
      const wire = parseOrThrow(CalendarWireSchema, "GET /api/v1/calendar", await transport.requestJson(path));
      if (wire.month !== query.month || wire.day !== query.day) throw protocolError("calendar-request-identity-mismatch");
      return wire;
    },

    async bootstrap(signal?: AbortSignal): Promise<FrontendBootstrapWire> {
      const controller = new AbortController();
      const combined = signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal]);
      const body = await transport.requestJson("/api/v1/bootstrap", { signal: combined });
      try {
        return await parseBootstrapInChunks("GET /api/v1/bootstrap", body);
      } catch (error) {
        controller.abort();
        throw error;
      }
    },

    async environment(signal?: AbortSignal): Promise<DashboardEnvironment> {
      return parseOrThrow(DashboardEnvironmentSchema, "GET /api/v1/environment", await transport.requestJson("/api/v1/environment", signal === undefined ? undefined : { signal }));
    },

    async searchRuns(input: CrossDateSearchQueryInput, signal?: AbortSignal): Promise<CrossDateSearchPage> {
      const query = CrossDateSearchQuerySchema.parse(input);
      const parameters = new URLSearchParams();
      parameters.set("q", query.q);
      parameters.set("scope", query.scope);
      for(const [key,value] of Object.entries(query.facets))if(value!==undefined)parameters.set(key,String(value));
      parameters.set("limit", String(query.limit));
      if (query.cursor !== undefined) parameters.set("cursor", query.cursor);
      const path = `/api/v1/search?${parameters.toString()}`;
      return parseOrThrow(
        CrossDateSearchPageSchema,
        "GET /api/v1/search",
        await transport.requestJson(path,{signal}),
      );
    }
}); }
