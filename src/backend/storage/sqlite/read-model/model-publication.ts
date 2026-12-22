import { AuthoritySnapshotChangedError, isAuthorityInspectionIntegrityFailure } from "../authority-errors.js";
import type { createModelBodyCache } from "./body-cache.js";
import type { ViewBody, ViewKey, ViewRefusal } from "./model-protocol.js";
import { refusalCauseOf, type RefusalCause } from "./refusal-cause.js";

type Body = ViewBody & { bodySeq: number };
export type Publication = ViewRefusal | { state: "published" | "partial"; key: ViewKey; view: Body };
type Cache = ReturnType<typeof createModelBodyCache<Body>>;
const BODY_LIMIT: RefusalCause = { detail: "body-limit-exceeded" };

function refused(key: ViewKey, cause: RefusalCause): ViewRefusal {
  return { state: "refused", key, code: "DASHBOARD_READ_MODEL_UNAVAILABLE", cause };
}

export function publication(view: Body): Publication {
  return { state: view.partial === true ? "partial" : "published", key: view.key, view };
}

function sourceFailure(error: unknown): boolean {
  const seen = new Set<Error>();
  for (let cause = error; cause instanceof Error && !seen.has(cause); cause = cause.cause) {
    if (cause instanceof AuthoritySnapshotChangedError || isAuthorityInspectionIntegrityFailure(cause)) return true;
    if ("code" in cause && cause.code === "ERR_SQLITE_ERROR") return true;
    if ("errcode" in cause && typeof cause.errcode === "number" && (cause.errcode & 0xff) === 10) return true;
    seen.add(cause);
  }
  return false;
}

export class ModelReadCancelled extends Error {}

export function withViewFallback<Value>(read: () => Value, fallback: (error: unknown) => Value): Value {
  try { return read(); }
  catch (error) {
    if (error instanceof ModelReadCancelled || sourceFailure(error)) throw error;
    return fallback(error);
  }
}

export function renderPublication(key: ViewKey, render: () => Body): Publication {
  return withViewFallback(() => {
    const view = render();
    return typeof view.body === "string" ? publication(view) : refused(key, { detail: "body-not-serialized" });
  }, error => refused(key, refusalCauseOf(error)));
}

type ActiveRun = (key: ViewKey) => boolean;

function reclaimQueuePins(cache: Cache, outcomes: Map<ViewKey, Publication>, removed: Set<ViewKey>, needed: number) {
  const displaced: ViewKey[] = [];
  let bytes = 0;
  for (const { key, size } of cache.pins()) {
    if (!key.startsWith("queue-day:") || outcomes.has(key) || removed.has(key)) continue;
    displaced.push(key);
    bytes += size;
    if (bytes >= needed) break;
  }
  if (bytes < needed) return 0;
  for (const key of displaced) outcomes.set(key, refused(key, BODY_LIMIT));
  return bytes;
}

function pinPriority(cache: Cache, key: ViewKey, active: ActiveRun) {
  if (active(key)) return cache.isPinned(key) ? 0 : 1;
  if (cache.isPinned(key)) return 2;
  return key.startsWith("queue-day:") ? 4 : 3;
}

function admit(cache: Cache, removed: Set<ViewKey>, outcomes: Map<ViewKey, Publication>, active: ActiveRun) {
  let remaining = cache.remainingAfter(new Set([...removed, ...outcomes.keys()]));
  const pins = [...outcomes.values()].filter(result => result.state !== "refused" && result.view.pinned);
  pins.sort((a, b) => pinPriority(cache, a.key, active) - pinPriority(cache, b.key, active));
  for (const result of pins) {
    if (result.state === "refused") continue;
    const size = Buffer.byteLength(result.view.body);
    if (size > remaining && active(result.key)) remaining += reclaimQueuePins(cache, outcomes, removed, size - remaining);
    if (size > remaining) outcomes.set(result.key, refused(result.key, BODY_LIMIT));
    else remaining -= size;
  }
  for (const [key, result] of outcomes) {
    if (result.state !== "refused" && !result.view.pinned && Buffer.byteLength(result.view.body) > remaining) outcomes.set(key, refused(key, BODY_LIMIT));
  }
  return outcomes.values();
}

export function applyPublications(cache: Cache, removed: Set<ViewKey>, outcomes: Map<ViewKey, Publication>, active: ActiveRun) {
  const failed: ViewRefusal[] = [], admitted: Body[] = [];
  for (const result of admit(cache, removed, outcomes, active)) {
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
