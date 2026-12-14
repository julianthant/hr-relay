import assert from "node:assert/strict";
import { it } from "vitest";
import {
  KUALI_ACTION_LIST_READY, KualiActionListObservationSchema, classifyKualiActionResolution, parseKualiActionHref,
} from "../../../src/models/ui/kuali-action-list.js";

const space = "a".repeat(24);
const actionId = "b".repeat(24);
const href = `/build/space/${space}/actions/${actionId}`;
const observed = KualiActionListObservationSchema.parse({
  pageStateId: KUALI_ACTION_LIST_READY, space, requestedDocumentNumber: "1234",
  matchedLinks: [{ name: "1234", href }], listedDocumentNumbers: ["2345", "1234", "2345"], observedAt: "2026-08-01T18:00:00.000Z",
});

it("resolves the action from the row link alone", () => {
  const snapshot = structuredClone(observed);
  const verdict = classifyKualiActionResolution(observed);
  assert.ok(verdict.state === "resolved");
  assert.equal(verdict.resolution.actionId, actionId);
  assert.equal(verdict.resolution.actionHref, href);
  assert.deepEqual(observed, snapshot);
  const missing = { ...observed, matchedLinks: [{ name: actionId, href: null }] };
  assert.equal(classifyKualiActionResolution(missing).state, "unreadable-link");
});

it("keeps observations free of verdicts", () => {
  assert.deepEqual(KualiActionListObservationSchema.parse(observed), observed);
  assert.throws(() => KualiActionListObservationSchema.parse({ ...observed, state: "resolved" }));
});

it("requires the observed space prefix", () => {
  assert.equal(parseKualiActionHref(href, space), actionId);
  assert.equal(parseKualiActionHref(href, "c".repeat(24)), undefined);
  assert.equal(parseKualiActionHref(href.replace(space, space + "1"), space), undefined);
});

it("preserves neighbor order and duplicates on a miss", () => {
  const verdict = classifyKualiActionResolution({ ...observed, matchedLinks: [] });
  assert.ok(verdict.state === "not-in-action-list");
  assert.deepEqual(verdict.listedDocumentNumbers, ["2345", "1234", "2345"]);
});

it("reports relative links as unreadable", () => {
  assert.equal(parseKualiActionHref(href.slice(1), space), undefined);
  assert.equal(parseKualiActionHref("https://example.org" + href, space), actionId);
  assert.equal(parseKualiActionHref("not a URL", space), undefined);
});
