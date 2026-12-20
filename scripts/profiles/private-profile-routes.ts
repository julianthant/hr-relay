import { createDashboardConnection } from "../../src/dashboard/client/index.js";
import { ProfileSession } from "../../src/dashboard/client/profile-session.js";
import { posted } from "../../src/dashboard/client/profile-wire.js";
import { WIRE_ERROR_BODY } from "../../src/dashboard/client/errors.js";
import { ProfileLoginChangeResultSchema, ProfileLoginRequestSchema, ProfilePasswordChangeRequestSchema,
  ProfileSignUpRequestSchema, type ProfileSignUpRequest, type ProfileLoginRequest } from "../../src/models/profiles/public-profile.js";

const RESUME = "/api/v1/profile/resume";

class PrivateSession extends ProfileSession {
  override headers(path: string) {
    const headers = super.headers(path);
    const proof = this.credentials.resumeProof();
    if (proof && (path === RESUME || path === "/api/v1/profile/state")) headers["x-relay-resume"] = proof;
    return headers;
  }
}

export function privateProfileRoutes(input: Parameters<typeof createDashboardConnection>[0]) {
  const origin = new URL(input.baseUrl).origin;
  const session = new PrivateSession(typeof window !== "undefined" && window.location?.origin === origin ? window : undefined);
  const { client, transport } = createDashboardConnection(input, session);
  return {
    ...client,
    signUpProfile: (request: ProfileSignUpRequest) => session.activate(transport, "/api/v1/profile/sign-up", posted(ProfileSignUpRequestSchema.parse(request))),
    signIn: (request: ProfileLoginRequest) => session.activate(transport, "/api/v1/profile/sign-in", posted(ProfileLoginRequestSchema.parse(request))),
    resume: () => session.activate(transport, RESUME, posted({}), true),
    async changePassword(request: { currentPassword: string; newPassword: string }) {
      const { body } = await transport.requestJsonResponse("/api/v1/profile/account/password", posted(ProfilePasswordChangeRequestSchema.parse(request)));
      const wire = WIRE_ERROR_BODY.safeParse(body);
      return ProfileLoginChangeResultSchema.parse(wire.success ? { state: "refused", code: wire.data.code } : body);
    },
  };
}

export type PrivateProfileRoutes = ReturnType<typeof privateProfileRoutes>;
