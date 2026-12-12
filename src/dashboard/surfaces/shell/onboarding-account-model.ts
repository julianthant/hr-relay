import { useMemo, useRef, useState, type RefObject } from "react";
import type { PublicProfileState } from "../../../models/profiles/public-profile.js";
import type { SessionCore } from "./onboarding-session-model.js";

type ProfileAccountDeletion = { state: "idle" } | { state: "deleting" } | { state: "uncertain" }
  | { state: "refused"; code: Extract<PublicProfileState, { state: "refused" | "error" }>["code"] };
type ActiveProfile = Extract<PublicProfileState, { state: "active" }>;
type Selection = Readonly<{ client: SessionCore["client"]; enabled: boolean; profileId: string | undefined; epoch: ActiveProfile["epoch"] | undefined; duoState: ActiveProfile["duoState"] | undefined }>;
type Deletion = { selection: Selection; outcome: ProfileAccountDeletion };
type DeletionContext = Readonly<{ core: SessionCore; selection: Selection; currentSelection: RefObject<Selection>; deletionRef: RefObject<Deletion | undefined>; publish: (outcome: ProfileAccountDeletion) => void }>;

async function deleteProfileAccount({ core, selection, currentSelection, deletionRef, publish }: DeletionContext, active: ActiveProfile | undefined): Promise<void> {
  const { client, live, generation, busy, settle } = core;
  if (!live.current || currentSelection.current !== selection || active?.duoState !== "ready" || busy.current || deletionRef.current?.selection === selection) return;
  const request = ++generation.current; busy.current = true;
  const current = () => live.current && generation.current === request && currentSelection.current === selection;
  publish({ state: "deleting" });
  try {
    const value = await client.deleteProfileAccount({ confirmed: true, expectedProfileId: active.profileId, expectedEpoch: active.epoch });
    if (!current()) return;
    if (value.state === "signed-out") settle(value);
    else if (value.state === "refused" || value.state === "error") publish({ state: "refused", code: value.code });
    else publish({ state: "uncertain" });
  } catch {
    if (current()) publish({ state: "uncertain" });
  } finally { if (generation.current === request) busy.current = false; }
}

async function logOutProfile(core: SessionCore): Promise<void> {
  const { client, live, generation, busy, settle, setSettlement } = core;
  const request = ++generation.current; busy.current = true;
  try { const value = await client.logOutProfile(); if (live.current && generation.current === request) settle(value); }
  catch { if (live.current && generation.current === request) setSettlement({ client, failure: true }); }
  finally { if (generation.current === request) busy.current = false; }
}

export function useProfileAccountActions(core: SessionCore, active: ActiveProfile | undefined) {
  const { client, enabled } = core;
  const selection = useMemo<Selection>(() => ({ client, enabled, profileId: active?.profileId, epoch: active?.epoch, duoState: active?.duoState }), [client, enabled, active?.profileId, active?.epoch, active?.duoState]);
  const currentSelection = useRef(selection); currentSelection.current = selection;
  const [deletion, setDeletion] = useState<Deletion>();
  const deletionRef = useRef<Deletion | undefined>(undefined);
  const accountDeletion: ProfileAccountDeletion = deletion?.selection === selection ? deletion.outcome : { state: "idle" };
  const publish = (outcome: ProfileAccountDeletion) => {
    const value = { selection, outcome }; deletionRef.current = value; setDeletion(value);
  };
  return { accountDeletion, currentSelection,
    deleteAccount: (): Promise<void> => deleteProfileAccount({ core, selection, currentSelection, deletionRef, publish }, active),
    logout: async (): Promise<void> => {
      if (deletionRef.current?.selection === selection) return;
      await logOutProfile(core);
    },
  };
}
