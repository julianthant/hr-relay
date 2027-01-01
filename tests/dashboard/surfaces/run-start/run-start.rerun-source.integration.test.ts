// @vitest-environment jsdom
import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { z } from "zod";
import { createRunJourneyWorld } from "../../../support/helpers/dashboard/run-journey-world.js";
import { EXECUTOR_EID } from "../../../support/helpers/executor-sessions.js";

const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const toasts = () => [...document.querySelectorAll('[data-slot="toast"]')].map(toast => toast.textContent ?? "");

function subtitle(): string | null | undefined {
  const described = dialog()?.getAttribute("aria-describedby");
  return described ? document.getElementById(described)?.textContent : undefined;
}

it("names the failed person under Rerun, keeps them out of the link and says queued only after Start", async () => {
  const relay = await world.open();
  relay.breakUcpath();
  const source = await relay.start("person-lookup", { mode: "search", emplId: EXECUTOR_EID, crmCheck: true, keepNonHdh: false, includeCrmDates: true });
  await relay.ends(source, "failed");
  await relay.show(source);
  const row = await relay.queueRow(source);

  await relay.press(() => document.querySelector(`[data-demo-row-id="${source}"]`), /^Rerun$/u);
  assert.equal(toasts().some(toast => toast.includes("Rerun queued")), false);
  const expectedSubtitle = `Person Lookup · ${EXECUTOR_EID}`;
  await relay.waitFor(() => subtitle() === expectedSubtitle ? true : undefined, "the Rerun subtitle");
  assert.equal(subtitle(), expectedSubtitle);
  const link = new URLSearchParams(window.location.search);
  const view = z.object({ launchRerun: z.unknown() }).parse(JSON.parse(link.get("view") ?? "null"));
  assert.deepEqual(view.launchRerun, { runId: source, expectedVersion: row.rowRevision, traceId: row.traceId });
  assert.equal(link.toString().includes(EXECUTOR_EID), false);

  relay.repairUcpath();
  await relay.press(dialog, /^Next$/u);
  assert.deepEqual(relay.stored.runs().map(run => run.runId), [source]);
  assert.equal(toasts().some(toast => toast.includes("Rerun queued")), false);
  await relay.press(dialog, /^Start (?:live )?run$/u);
  await relay.waitFor(() => toasts().find(toast => toast.includes("Rerun queued")), "the Rerun confirmation");
  const next = await relay.waitFor(() => relay.stored.runs().find(run => run.runId !== source), "the new run");
  await relay.ends(next.runId, "done");
  assert.equal(relay.stored.writeIntents(), 0);
}, 180_000);
