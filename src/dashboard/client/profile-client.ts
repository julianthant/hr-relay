import { DismissAccountDeletionNoticeSchema } from "../../models/profiles/account-deletion-notice.js";
import type { z } from "zod";
import { DeleteProfileAccountRequestSchema, ProfileDetailsChangeRequestSchema, ProfileDuoKeyChangeRequestSchema, ProfileDuoKeyChangeResponseSchema,
  ProfileDuoKeysReadSchema, ProfileDuoKeysScopeSchema,
  type DeleteProfileAccountRequest, type DuoKeyChangeResult, type DuoKeysSnapshot, type ProfileDetailsChangeResultSchema,
  type PublicProfileState } from "../../models/profiles/public-profile.js";
import { schemaError } from "./errors.js";
import type { ProfileSession } from "./profile-session.js";
import { DELETE_PROFILE_ACCOUNT_PATH, parseDetailsChange, posted } from "./profile-wire.js";
import { parseOrThrow } from "./queries/query-parse.js";
import type { DashboardTransport } from "./transport.js";

type DuoKeysScope = z.infer<typeof ProfileDuoKeysScopeSchema>;
const DUO_KEYS_PATH = "/api/v1/profile/account/duo-keys";

export interface ProfileClient {
  readProfileSession(signal?: AbortSignal): Promise<PublicProfileState>;
  subscribeProfileSessionStale(listener: () => void): () => void;
  changeProfileDetails(request: z.infer<typeof ProfileDetailsChangeRequestSchema>): Promise<z.infer<typeof ProfileDetailsChangeResultSchema>>;
  readProfileDuoKeys(scope: DuoKeysScope, signal?: AbortSignal): Promise<DuoKeysSnapshot>;
  changeProfileDuoKey(request: z.infer<typeof ProfileDuoKeyChangeRequestSchema>): Promise<DuoKeyChangeResult>;
  dismissAccountDeletionNotice(noticeId: string): Promise<void>;
  deleteProfileAccount(request: DeleteProfileAccountRequest): Promise<PublicProfileState>;
}

function duoKeysOwner(current: ProfileSession["current"], scope: DuoKeysScope): (identity: DuoKeysScope) => void {
  const owner = current();
  if (owner === undefined || owner.profileId !== scope.profileId || owner.epoch !== scope.epoch) throw schemaError(DUO_KEYS_PATH, "Duo key session changed");
  return identity => {
    if (owner !== current() || identity.profileId !== scope.profileId || identity.epoch !== scope.epoch) throw schemaError(DUO_KEYS_PATH, "Duo key session changed");
  };
}

function createDuoKeysClient(transport: DashboardTransport, session: ProfileSession): Pick<ProfileClient, "readProfileDuoKeys" | "changeProfileDuoKey"> {
  return {
    async readProfileDuoKeys(scope, signal) {
      const assertOwner = duoKeysOwner(() => session.duoKeysReadOwner(), ProfileDuoKeysScopeSchema.parse(scope));
      const result = parseOrThrow(ProfileDuoKeysReadSchema, DUO_KEYS_PATH, await transport.requestJson(DUO_KEYS_PATH, signal === undefined ? undefined : { signal }));
      assertOwner(result);
      return result.snapshot;
    },
    async changeProfileDuoKey(request) {
      const parsed = ProfileDuoKeyChangeRequestSchema.parse(request), assertOwner = duoKeysOwner(() => session.current(), parsed);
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
    async deleteProfileAccount(request) {
      return session.end(transport, DELETE_PROFILE_ACCOUNT_PATH, DeleteProfileAccountRequestSchema.parse(request));
    },
    async changeProfileDetails(request) {
      return parseDetailsChange(await change("/api/v1/profile/account/details", ProfileDetailsChangeRequestSchema.parse(request)));
    },
    async dismissAccountDeletionNotice(noticeId) {
      const path = "/api/v1/profile/account/deletion-notice/dismiss";
      const dismissed = DismissAccountDeletionNoticeSchema.safeParse(await change(path, DismissAccountDeletionNoticeSchema.parse({ noticeId })));
      if (dismissed.data?.noticeId !== noticeId) throw schemaError(path, "Deletion notice response changed");
    },
    ...createDuoKeysClient(transport, session),
  };
}
