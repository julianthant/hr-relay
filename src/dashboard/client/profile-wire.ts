import { ERROR_CATALOG, ErrorCatalogCodeSchema } from "../../models/failures/error-catalog.js";
import { ProfileDetailsChangeResultSchema, PublicProfileStateSchema, type PublicProfileState } from "../../models/profiles/public-profile.js";
import { DashboardClientError, WIRE_ERROR_BODY } from "./errors.js";

export const posted = (body: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(body) });

export const DELETE_PROFILE_ACCOUNT_PATH = "/api/v1/profile/delete-account";

export function isFinalSignedOut(state: PublicProfileState): boolean {
  return state.state === "signed-out" && !state.logoutIncomplete;
}

function refusalOr(body: unknown): unknown {
  const wire = WIRE_ERROR_BODY.safeParse(body);
  return wire.success ? { state: "refused", code: wire.data.code } : body;
}

export const parseDetailsChange = (body: unknown) => ProfileDetailsChangeResultSchema.parse(refusalOr(body));
export const parseProfileState = (body: unknown): PublicProfileState => PublicProfileStateSchema.parse(refusalOr(body));

export function codedReenrolFailure(status: number, body: unknown): DashboardClientError | undefined {
  const wire = WIRE_ERROR_BODY.safeParse(body);
  if (wire.success) {
    const code = ErrorCatalogCodeSchema.safeParse(wire.data.code);
    if (!code.success) return undefined;
    return new DashboardClientError({ kind: "http", status, code: code.data, message: wire.data.message, retryable: wire.data.retryable });
  }
  const parsed = PublicProfileStateSchema.safeParse(body);
  if (!parsed.success) return undefined;
  if (parsed.data.state === "refused") return new DashboardClientError({ kind: "http", status, code: parsed.data.code, message: ERROR_CATALOG[parsed.data.code].text, busyCounts: parsed.data.busyCounts });
  if (parsed.data.state !== "error") return undefined;
  const code = ErrorCatalogCodeSchema.safeParse(parsed.data.code);
  if (!code.success) return undefined;
  return new DashboardClientError({ kind: "http", status, code: code.data, message: ERROR_CATALOG[code.data].text });
}
