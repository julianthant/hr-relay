import { useMemo, useRef, useState } from "react";
import { createErrorCatalogFailure } from "../../../models/failures/error-catalog.js";
import type { PublicProfileState } from "../../../models/profiles/public-profile.js";
import { ErrorCodeSchema } from "../../../rules/identity/ids.js";
import { readDeadlineExpired } from "../../client/read-deadline.js";
import { isFinalSignedOut } from "../../client/profile-wire.js";
import { failedState } from "./onboarding-profile-state.js";
import type { SessionCore } from "./onboarding-session-model.js";

export const DASHBOARD_READ_FAILED = ErrorCodeSchema.parse(createErrorCatalogFailure("DASHBOARD_READ_FAILED", {}).code);

type ProfileAccountDeletion = { state: "idle" } | { state: "deleting" } | { state: "uncertain"; reason?: "pending" | "incomplete"; recorded?: true }
  | { state: "refused"; code: Extract<PublicProfileState, { state: "refused" | "error" }>["code"]; recorded?: true | "unknown"; unreadableWriteRunId?: string | undefined };
type ActiveProfile = Extract<PublicProfileState, { state: "active" }>;

export async function runExclusive<T>({ watch, generation, busy }: SessionCore, work: (current: () => boolean) => Promise<T>): Promise<T> {
  const current = watch(++generation.current);
  busy.current = true;
  try { return await work(current); } finally { if (current()) busy.current = false; }
}

export function useProfileAccountActions(core: SessionCore, active: ActiveProfile | undefined) {
  const { client, enabled } = core;
  const selection = useMemo(
    () => ({ client, enabled, profileId: active?.profileId, epoch: active?.epoch, duoState: active?.duoState }),
    [client, enabled, active?.profileId, active?.epoch, active?.duoState],
  );
  const currentSelection = useRef(selection);
  currentSelection.current = selection;
  const [deletion, setDeletion] = useState<{ selection: typeof selection; outcome: ProfileAccountDeletion }>();
  const deletionRef = useRef<typeof deletion>(undefined);
  const accountDeletion: ProfileAccountDeletion = deletion?.selection === selection ? deletion.outcome : { state: "idle" };
  const publish = (outcome: ProfileAccountDeletion) => {
    const value = { selection, outcome };
    deletionRef.current = value;
    setDeletion(value);
  };
  return { accountDeletion,
    deleteAccount: async (onErased?: () => void): Promise<void> => {
      if (!core.live.current || currentSelection.current !== selection || active === undefined || core.busy.current || deletionRef.current?.selection === selection) return;
      await runExclusive(core, async watched => {
        const current = () => watched() && currentSelection.current === selection;
        publish({ state: "deleting" });
        try {
          const value = await client.deleteProfileAccount({ confirmed: true, expectedProfileId: active.profileId, expectedEpoch: active.epoch });
          if (!current()) return;
          if (isFinalSignedOut(value)) {
            core.restart(false);
            onErased?.();
            await core.read().then(fresh => {
              if (watched()) core.settle(fresh);
            }, (error: unknown) => {
              if (!watched()) return;
              if (readDeadlineExpired(error)) core.settle({ state: "error", code: DASHBOARD_READ_FAILED });
              else core.fail();
            });
          }
          else if (failedState(value)) publish({ state: "refused", code: value.code,
            ...(value.unreadableWriteRunId !== undefined && { unreadableWriteRunId: value.unreadableWriteRunId }),
            ...(value.deletionRecorded && { recorded: value.deletionRecorded }) });
          else if (value.state === "cancelling") publish({ state: "uncertain", reason: "pending", ...(value.deletionRecorded && { recorded: true }) });
          else if (value.state === "signed-out" && value.logoutIncomplete) publish({ state: "uncertain", reason: "incomplete" });
          else publish({ state: "uncertain" });
        } catch { if (current()) publish({ state: "uncertain" }); }
      });
    },
  };
}
