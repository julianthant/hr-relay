import { AuthoritySnapshotChangedError, isAuthorityInspectionIntegrityFailure } from "../authority-errors.js";
import type { createModelBodyCache } from "./body-cache.js";
import type { ViewBody, ViewKey, ViewRefusal } from "./model-protocol.js";

type Body = ViewBody & { bodySeq: number };
export type Publication = ViewRefusal | { state: "published" | "partial"; key: ViewKey; view: Body };
type Cache = ReturnType<typeof createModelBodyCache<Body>>;

function refused(key: ViewKey): ViewRefusal {
  return { state: "refused", key, code: "DASHBOARD_READ_MODEL_UNAVAILABLE" };
}

export function publication(view: Body): Publication {
  return { state: view.partial === true ? "partial" : "published", key: view.key, view };
}

export function renderPublication(key: ViewKey, render: () => Body): Publication {
  try {
    const view = render();
    return typeof view.body === "string" ? publication(view) : refused(key);
  } catch (error) {
    if (error instanceof AuthoritySnapshotChangedError || isAuthorityInspectionIntegrityFailure(error)) throw error;
    return refused(key);
  }
}

function reservePins(cache: Cache, replaced: ReadonlySet<ViewKey>, outcomes: Map<ViewKey, Publication>): number {
  let remaining = cache.remainingAfter(replaced);
  for (const result of outcomes.values()) {
    if (result.state !== "refused" && result.view.pinned && !result.key.startsWith("queue-day:")) remaining -= Buffer.byteLength(result.view.body);
  }
  if (remaining >= 0) return remaining;
  for (const { key, size } of cache.pins()) {
    if (replaced.has(key) || !key.startsWith("queue-day:")) continue;
    outcomes.set(key, refused(key));
    remaining += size;
    if (remaining >= 0) break;
  }
  return remaining;
}

function admit(cache: Cache, removed: Set<ViewKey>, outcomes: Map<ViewKey, Publication>) {
  const replaced = new Set([...removed, ...outcomes.keys()]);
  let remaining = reservePins(cache, replaced, outcomes);
  for (const [key, result] of outcomes) {
    if (result.state === "refused" || !key.startsWith("queue-day:") || !result.view.pinned) continue;
    const size = Buffer.byteLength(result.view.body);
    if (size > remaining) outcomes.set(key, refused(key));
    else remaining -= size;
  }
  for (const [key, result] of outcomes) {
    if (result.state !== "refused" && key.startsWith("queue-day:") && !result.view.pinned
      && Buffer.byteLength(result.view.body) > remaining) outcomes.set(key, refused(key));
  }
  return outcomes.values();
}

export function applyPublications(cache: Cache, removed: Set<ViewKey>, outcomes: Map<ViewKey, Publication>) {
  const failed: ViewRefusal[] = [], admitted: Body[] = [];
  for (const result of admit(cache, removed, outcomes)) {
    if (result.state === "refused") {
      failed.push(result);
      removed.add(result.key);
    } else if (result.state === "partial" && !result.view.pinned) removed.add(result.key);
    else admitted.push(result.view);
  }
  const evicted = cache.apply(removed, admitted.map(value => ({ key: value.key, pinned: value.pinned, value })));
  for (const key of evicted) removed.add(key);
  return { failed, views: admitted.filter(({ key }) => !removed.has(key)) };
}
