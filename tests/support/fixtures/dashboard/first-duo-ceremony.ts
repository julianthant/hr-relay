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

export function firstDuoCeremonyReplies(ready: DuoReenrolState, portal: Promise<Response>) {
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
