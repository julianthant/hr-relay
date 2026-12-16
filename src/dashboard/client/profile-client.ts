import type { z } from "zod";
import { DeleteProfileAccountRequestSchema, ProfileDetailsChangeRequestSchema, ProfileDuoKeyChangeRequestSchema, ProfileDuoKeyChangeResponseSchema,
  ProfileDuoKeysReadSchema, ProfileDuoKeysScopeSchema, ProfileLoginRequestSchema, ProfilePasswordChangeRequestSchema, ProfileSignUpRequestSchema,
  ProfileUsernameChangeRequestSchema, type DeleteProfileAccountRequest, type DuoKeyChangeResult, type DuoKeysSnapshot, type ProfileDetailsChangeResultSchema,
  type ProfileLoginChangeResultSchema, type ProfileLoginRequest, type ProfileSignUpRequest, type PublicProfileState } from "../../models/profiles/public-profile.js";
import { schemaError } from "./errors.js";
import { RESUME_PATH } from "./profile-credentials.js";
import type { ProfileSession } from "./profile-session.js";
import { parseDetailsChange, parseLoginChange, posted } from "./profile-wire.js";
import { parseOrThrow } from "./queries/query-parse.js";
import type { DashboardTransport } from "./transport.js";

type ProfileLoginChangeResult = z.infer<typeof ProfileLoginChangeResultSchema>;
type DuoKeysScope = z.infer<typeof ProfileDuoKeysScopeSchema>;
const DUO_KEYS_PATH = "/api/v1/profile/account/duo-keys";

export interface ProfileClient {
  readProfileSession(signal?: AbortSignal): Promise<PublicProfileState>;
  subscribeProfileSessionStale(listener: () => void): () => void;
  signInProfile(request: ProfileLoginRequest): Promise<PublicProfileState>;
  resumeProfile(): Promise<PublicProfileState>;
  signUpProfile(request: ProfileSignUpRequest): Promise<PublicProfileState>;
  logOutProfile(): Promise<PublicProfileState>;
  changeProfilePassword(request: z.infer<typeof ProfilePasswordChangeRequestSchema>): Promise<ProfileLoginChangeResult>;
  changeProfileUsername(request: z.infer<typeof ProfileUsernameChangeRequestSchema>): Promise<ProfileLoginChangeResult>;
  changeProfileDetails(request: z.infer<typeof ProfileDetailsChangeRequestSchema>): Promise<z.infer<typeof ProfileDetailsChangeResultSchema>>;
  readProfileDuoKeys(scope: DuoKeysScope, signal?: AbortSignal): Promise<DuoKeysSnapshot>;
  changeProfileDuoKey(request: z.infer<typeof ProfileDuoKeyChangeRequestSchema>): Promise<DuoKeyChangeResult>;
  deleteProfileAccount(request: DeleteProfileAccountRequest): Promise<PublicProfileState>;
}

function duoKeysOwner(session: ProfileSession, scope: DuoKeysScope): (identity: DuoKeysScope) => void {
  const owner = session.current();
  if (owner === undefined || owner.profileId !== scope.profileId || owner.epoch !== scope.epoch) throw schemaError(DUO_KEYS_PATH, "Duo key session changed");
  return identity => {
    if (owner !== session.current() || identity.profileId !== scope.profileId || identity.epoch !== scope.epoch) throw schemaError(DUO_KEYS_PATH, "Duo key session changed");
  };
}

function createDuoKeysClient(transport: DashboardTransport, session: ProfileSession): Pick<ProfileClient, "readProfileDuoKeys" | "changeProfileDuoKey"> {
  return {
    async readProfileDuoKeys(scope, signal) {
      const assertOwner = duoKeysOwner(session, ProfileDuoKeysScopeSchema.parse(scope));
      const result = parseOrThrow(ProfileDuoKeysReadSchema, DUO_KEYS_PATH, await transport.requestJson(DUO_KEYS_PATH, signal === undefined ? undefined : { signal }));
      assertOwner(result);
      return result.snapshot;
    },
    async changeProfileDuoKey(request) {
      const parsed = ProfileDuoKeyChangeRequestSchema.parse(request), assertOwner = duoKeysOwner(session, parsed);
      const result = parseOrThrow(ProfileDuoKeyChangeResponseSchema, DUO_KEYS_PATH, await transport.requestJson(DUO_KEYS_PATH, posted(parsed)));
      assertOwner(result);
      if (result.commandId !== parsed.change.commandId) throw schemaError(DUO_KEYS_PATH, "Duo key command identity changed");
      return result.result;
    },
  };
}

export function createProfileClient(transport: DashboardTransport, session: ProfileSession): ProfileClient {
  const change = async (path: string, body: unknown): Promise<unknown> => (await transport.requestJsonResponse(path, posted(body))).body;
  return {
    readProfileSession: signal => session.read(transport, signal),
    subscribeProfileSessionStale: listener => session.subscribeStale(listener),
    async signInProfile(request) {
      return session.activate(transport, "/api/v1/profile/sign-in", posted(ProfileLoginRequestSchema.parse(request)));
    },
    async resumeProfile() {
      return session.activate(transport, RESUME_PATH, posted({}));
    },
    async signUpProfile(request) {
      return session.activate(transport, "/api/v1/profile/sign-up", posted(ProfileSignUpRequestSchema.parse(request)));
    },
    async deleteProfileAccount(request) {
      return session.end(transport, "/api/v1/profile/delete-account", DeleteProfileAccountRequestSchema.parse(request));
    },
    async logOutProfile() {
      return session.end(transport, "/api/v1/profile/logout", {});
    },
    async changeProfilePassword(request) {
      return parseLoginChange(await change("/api/v1/profile/account/password", ProfilePasswordChangeRequestSchema.parse(request)));
    },
    async changeProfileUsername(request) {
      return parseLoginChange(await change("/api/v1/profile/account/username", ProfileUsernameChangeRequestSchema.parse(request)));
    },
    async changeProfileDetails(request) {
      return parseDetailsChange(await change("/api/v1/profile/account/details", ProfileDetailsChangeRequestSchema.parse(request)));
    },
    ...createDuoKeysClient(transport, session),
  };
}
