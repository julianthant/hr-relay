import { useMemo, useRef, useState } from "react";
import type { PublicProfileState } from "../../../models/profiles/public-profile.js";
import { failedState } from "./onboarding-profile-state.js";
import type { SessionCore } from "./onboarding-session-model.js";

type ProfileAccountDeletion = { state: "idle" } | { state: "deleting" } | { state: "uncertain" }
  | { state: "refused"; code: Extract<PublicProfileState, { state: "refused" | "error" }>["code"] };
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
          if (value.state === "signed-out") {
            core.restart(false);
            onErased?.();
            await client.readProfileSession().then(fresh => {
              if (watched()) core.settle(fresh);
            }, () => { if (watched()) core.fail(); });
          }
          else if (failedState(value)) publish({ state: "refused", code: value.code });
          else publish({ state: "uncertain" });
        } catch { if (current()) publish({ state: "uncertain" }); }
      });
    },
    logout: async (): Promise<void> => {
      if (deletionRef.current?.selection === selection) return;
      await runExclusive(core, async current => {
        try {
          const value = await client.logOutProfile();
          if (current()) core.settle(value);
        } catch { if (current()) core.restart(true); }
      });
    },
  };
}
