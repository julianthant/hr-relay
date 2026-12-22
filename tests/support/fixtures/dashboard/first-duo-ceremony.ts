import assert from "node:assert/strict";
import type { DuoReenrolState } from "../../../../src/models/profiles/public-profile.js";

const attemptId = "00000000-0000-4000-8000-000000000005";

export function firstDuoReady(profileId: string, operationId: string): DuoReenrolState {
  return {
    state: "duo-reenrol", profileId, operationId, step: "ready", browser: { state: "open", generation: 1 },
    methods: { key: { state: "complete", operatorConfirmed: true, ceremonyObserved: true,
      portalAccepted: false, exactCredentialRequestObserved: false } },
  };
}

export function firstDuoKeyReadback(profileId: string, epoch: number, outcome: "empty" | "refused" | "foreign epoch"): Response {
  if (outcome === "refused") return Response.json({ state: "refused", code: "PROFILE_AUTHORITY_UNAVAILABLE" }, { status: 409 });
  const keys = outcome === "empty" ? []
    : [{ id: "a".repeat(64), shortId: "aB12cd34", name: "Test key", addedAt: "2026-11-10T16:30:00.000Z" }];
  return Response.json({ profileId, epoch: outcome === "foreign epoch" ? epoch + 1 : epoch, snapshot: { revision: 2, keys } });
}

export function firstDuoIdle(ready: DuoReenrolState): DuoReenrolState {
  return { ...ready, step: "duo", methods: { key: {
    state: "idle", ceremonyObserved: false, portalAccepted: false, operatorConfirmed: false, exactCredentialRequestObserved: false,
  } } };
}

function firstDuoCeremonyReplies(ready: DuoReenrolState, portal: Promise<Response>) {
  let draft: DuoReenrolState = { ...firstDuoIdle(ready), browser: { state: "closed", generation: 0 } };
  return (action: string | undefined, body: unknown): Response | Promise<Response> => {
    switch (action) {
      case "begin": return Response.json(draft);
      case "read":
        assert.deepEqual(body, { operationId: ready.operationId });
        if (draft.methods.key.state === "pending") {
          draft = { ...ready, methods: { key: { ...ready.methods.key, attemptId, operatorConfirmed: false, portalAccepted: true } } };
        }
        return Response.json(draft);
      case "reopen":
        draft = { ...draft, browser: ready.browser };
        return Response.json(draft);
      case "portal": return portal;
      case "start":
        draft = { ...draft, methods: { key: { ...draft.methods.key, state: "pending", attemptId } } };
        return Response.json(draft);
      default: assert.fail(`Unexpected first Duo action: ${action}`);
    }
  };
}

type Workspace = { profileId: string; epoch: number };

function beginResponse(outcome: string, closed: boolean, late: Promise<Response>, ready: DuoReenrolState) {
  if (outcome === "late") return late;
  if (outcome === "missing") return Response.json({ state: "refused", code: "PROFILE_AUTHORITY_UNAVAILABLE" }, { status: 409 });
  if (outcome.startsWith("interrupted")) {
    const interrupted = { ...ready, cancelOnly: true, step: "duo",
      methods: { key: { ...ready.methods.key, state: "unavailable", operatorConfirmed: false, ceremonyObserved: false } } };
    if (!closed) return Response.json(interrupted);
    return Response.json({ ...ready, operationId: "00000000-0000-4000-8000-000000000004", step: "duo",
      methods: { key: { ...interrupted.methods.key, state: "idle" } } });
  }
  return Response.json(outcome === "foreign" ? { ...ready, profileId: ready.operationId } : ready);
}

function finishRefusal(outcome: string, active: Workspace, initial: Workspace): Response | undefined {
  if (outcome === "interrupted-busy") return Response.json({ state: "refused", code: "PROFILE_TRANSITION_BLOCKED" }, { status: 409 });
  if (outcome === "interrupted-closure") return Response.json({ state: "refused", code: "BROWSER_CLOSURE_UNPROVED" }, { status: 409 });
  if (outcome === "changed") return Response.json({ state: "refused", code: "PROFILE_AUTHORITY_CHANGED" }, { status: 409 });
  if (outcome === "lost" || outcome === "interrupted-lost") throw new TypeError("lost");
  if (outcome === "interrupted-epoch") return Response.json({ ...initial, epoch: initial.epoch + 1 });
  if (outcome === "epoch") return Response.json({ ...active, epoch: active.epoch + 1 });
  return undefined;
}

export function firstDuoReplies(outcome: string, active: Workspace, ready: DuoReenrolState) {
  const initial = { ...active, duoState: "not-set-up", account: {} };
  let committed = false;
  let closed = false;
  const calls: unknown[] = [];
  const late = Promise.withResolvers<Response>();
  const ceremony = outcome.startsWith("ceremony-") ? firstDuoCeremonyReplies(ready, late.promise) : undefined;
  const state = () => {
    if (closed && (outcome === "refused" || outcome === "interrupted-readback")) {
      return Response.json({ state: "refused", code: "PROFILE_TRANSITION_BLOCKED" }, { status: 409 });
    }
    if (closed && outcome.endsWith("malformed-readback")) return Response.json({ state: "active" });
    return Response.json(committed ? active : initial);
  };
  const keys = () => Response.json({ profileId: active.profileId, epoch: active.epoch,
    snapshot: { revision: 2, keys: !committed && !(closed && outcome === "interrupted-key") ? []
      : [{ id: "a".repeat(64), shortId: "aB12cd34", name: "Test key", addedAt: "2026-11-10T16:30:00.000Z" }] } });
  const reenrol = (path: string, init: RequestInit | undefined) => {
    const action = path.split("/").at(-1);
    if (action === "read" && !ceremony) return Response.json(ready);
    assert.ok(typeof init?.body === "string");
    const body: unknown = JSON.parse(init.body);
    if (action !== "read") calls.push([action, body]);
    if (ceremony) return ceremony(action, body);
    if (path.endsWith("/begin")) return beginResponse(outcome, closed, late.promise, ready);
    const refusal = finishRefusal(outcome, active, initial);
    if (refusal !== undefined) return refusal;
    closed = true;
    committed = path.endsWith("/commit");
    return Response.json(committed ? active : initial);
  };
  return { calls, late, state, keys, reenrol, closed: () => closed };
}
