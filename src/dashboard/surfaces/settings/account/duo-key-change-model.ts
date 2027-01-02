import { useEffect, useRef, useState, type RefObject } from "react";
import { operatorFailureSentence } from "../../../../models/failures/error-catalog.js";
import { readBack } from "../../../app/commands/command-readback.js";
import type { DuoKeyChange } from "../../../../models/config/duo-credential-store.js";
import type { DuoKeyChangeResult, DuoKeysSnapshot } from "../../../../models/profiles/public-profile.js";
import { toastSentence, type useToasts } from "../../../ds/primitives/toast-model.js";

export interface DuoKeysPort {
  read(signal?: AbortSignal): Promise<DuoKeysSnapshot>;
  change(change: DuoKeyChange): Promise<DuoKeyChangeResult>;
}

export type SecurityKey = DuoKeysSnapshot["keys"][number];
export type KeyList = { readonly owner: DuoKeysPort; readonly state: "ready"; readonly snapshot: DuoKeysSnapshot }
  | { readonly owner: DuoKeysPort; readonly state: "failed" };
export type PendingKey = { readonly owner: DuoKeysPort; readonly kind: DuoKeyChange["kind"]; readonly keyId: string; readonly name: string };
type KeyChangeDeps = Readonly<{
  currentOwner: RefObject<DuoKeysPort | undefined>;
  setList: (list: KeyList) => void;
  refresh: () => void;
  setUnclear: (keyId: string, unclear: boolean) => void;
  toast: ReturnType<typeof useToasts>["toast"];
}>;

export function withPending(keys: readonly SecurityKey[], pending: readonly PendingKey[]): readonly SecurityKey[] {
  return pending.reduce((shown, change) => change.kind === "remove" ? shown.filter(key => key.id !== change.keyId)
    : shown.map(key => key.id === change.keyId ? { ...key, name: change.name } : key), keys);
}

function keyChangeFailed(deps: KeyChangeDeps, keyId: string, title: string): void {
  deps.toast({ key: `duo-key-${keyId}`, tone: "danger", title });
}

function settleKeyResult(change: PendingKey, revision: number, result: DuoKeyChangeResult, deps: KeyChangeDeps): number {
  const { owner, kind, keyId } = change;
  const notDone = `Security key not ${kind === "rename" ? "renamed" : "removed"}`;
  if (result.state === "name-in-use") {
    keyChangeFailed(deps, keyId, "Another security key already uses this name");
    return revision;
  }
  if (result.state === "refused") {
    if (result.code === "DUO_CREDENTIAL_CONFLICT") deps.refresh();
    if (result.code === "DUO_CREDENTIAL_UNCERTAIN") deps.setUnclear(keyId, true);
    else keyChangeFailed(deps, keyId, toastSentence(operatorFailureSentence(result.code), notDone));
    return revision;
  }
  deps.setUnclear(keyId, false);
  deps.setList({ owner, state: "ready", snapshot: result.snapshot });
  deps.toast({ key: `duo-key-${keyId}`, tone: "success", title: kind === "rename" ? "Security key renamed" : "Security key removed", duration: 3000 });
  return result.snapshot.revision;
}

async function confirmKeyChange(change: PendingKey, revision: number, deps: KeyChangeDeps): Promise<number> {
  const { owner, kind, keyId, name } = change;
  const settled = (snapshot: DuoKeysSnapshot) => {
    const row = snapshot.keys.find(key => key.id === keyId);
    return snapshot.revision > revision && (kind === "remove" ? row === undefined : row?.name === name);
  };
  const served = await readBack(signal => owner.read(signal), settled);
  if (deps.currentOwner.current !== owner) return revision;
  if (served === undefined) deps.refresh();
  else deps.setList({ owner, state: "ready", snapshot: served });
  if (served !== undefined && settled(served)) {
    deps.setUnclear(keyId, false);
    return served.revision;
  }
  deps.setUnclear(keyId, true);
  return revision;
}

export async function sendKeyChange(change: PendingKey, revision: number, deps: KeyChangeDeps): Promise<number> {
  const { owner, kind, keyId, name } = change;
  if (deps.currentOwner.current !== owner) return revision;
  const target = { commandId: globalThis.crypto.randomUUID(), keyId, expectedRevision: revision };
  try {
    const result = await owner.change(kind === "rename" ? { ...target, kind, name } : { ...target, kind });
    if (deps.currentOwner.current !== owner) return revision;
    return settleKeyResult(change, revision, result, deps);
  } catch {
    return confirmKeyChange(change, revision, deps);
  }
}

export function useDuoKeyList(port: DuoKeysPort | undefined) {
  const queued = useRef<Promise<number>>(Promise.resolve(0));
  const [list, setList] = useState<KeyList>();
  const [readAttempt, retry] = useState(0);
  const [unclearKeys, setUnclearKeys] = useState<ReadonlySet<string>>(new Set());
  const setUnclear = (keyId: string, unclear: boolean) =>
    setUnclearKeys(held => new Set([...held].filter(item => item !== keyId).concat(unclear ? [keyId] : [])));
  const currentOwner = useRef<DuoKeysPort | undefined>(undefined);
  useEffect(() => {
    if (port === undefined) return;
    currentOwner.current = port;
    const controller = new AbortController();
    const { signal } = controller;
    void port.read(signal).then(snapshot => {
      if (!signal.aborted) setList({ owner: port, state: "ready", snapshot });
    }, () => {
      if (!signal.aborted) setList({ owner: port, state: "failed" });
    });
    return () => {
      currentOwner.current = undefined;
      controller.abort();
    };
  }, [port, readAttempt]);
  const refresh = () => {
    setList(undefined);
    retry(value => value + 1);
  };
  return { queued, list, setList, currentOwner, refresh, unclear: unclearKeys.size > 0, setUnclear };
}

export function useSetupStart(begin: ((present: () => boolean) => Promise<string | undefined>) | undefined) {
  const [opening, setOpening] = useState(false);
  const [failure, report] = useState<string>();
  const start = async (present: () => boolean) => {
    if (!begin || !present() || opening) return;
    report(undefined);
    setOpening(true);
    try {
      const message = await begin(present);
      if (present() && message) report(toastSentence(message, "Could not open Duo setup"));
    } finally {
      setOpening(false);
    }
  };
  return { opening, failure, start };
}
