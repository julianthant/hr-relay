// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { describe, it } from "vitest";
import type { DashboardCommandBinding } from "../../../../../src/dashboard/app/dashboard-app-model.js";
import type { RunPanel } from "../../../../../src/models/dashboard/subscription.js";
import { RUN, clientFor, detail, page, selection } from "../../../../support/fixtures/dashboard/run-wiring-logs-fixtures.js";
import { mountRunWiring } from "../../../../support/helpers/dashboard/run-wiring-harness.js";
import { bound, commandBindingFixture, openStore, refused, serveRows, unreadable } from "../../../../support/helpers/dashboard/run-wiring-logs-harness.js";

const mount = mountRunWiring();
const servedRun = clientFor(path => path.endsWith("/logs") ? { section: "logs", payload: page() } : detail());
const readFailure = () => refused("DASHBOARD_READ_FAILED", true);
const shows = (text: string) => (document.body.textContent ?? "").includes(text);
const buttonNamed = (name: string) => [...document.querySelectorAll("button")].find(button => (button.getAttribute("aria-label") ?? button.textContent) === name);

async function openLogs(streamOpen = true) {
  const h = commandBindingFixture();
  const { client, reads } = unreadable();
  const rows = openStore();
  const asked = { stream: 0, day: 0 };
  rows.rereadWith(() => {
    if (streamOpen) asked.stream++;
    return streamOpen;
  });
  const dayState = { ...h.binding.authority.dayState, rows, refresh: () => { asked.day++; } };
  const binding: DashboardCommandBinding = { ...h.binding, authority: { ...h.binding.authority, dayState } };
  await mount(bound(client, binding, selection()));
  const serve = (panel?: RunPanel) => act(async () => { await serveRows(rows, servedRun, RUN, panel); });
  const press = (name: string) => act(async () => {
    const button = buttonNamed(name);
    assert.ok(button, `${name} is not offered`);
    button.focus();
    button.click();
  });
  return { asked, press, reads, serve };
}

describe("reading logs again after a failed read", () => {
  it("offers Retry when no logs loaded, and loads them", async () => {
    const h = await openLogs();
    await h.serve(readFailure());
    assert.ok(shows("Couldn't load logs."));
    await h.press("Retry");
    assert.deepEqual(h.asked, { stream: 1, day: 0 });
    assert.equal(shows("Couldn't load logs."), false);
    assert.equal(document.activeElement?.getAttribute("aria-label"), "Selected run logs");
    await h.serve();
    assert.ok(shows("Authoritative note 0"));
    assert.deepEqual(h.reads, []);
  });

  it("keeps the shown logs while Refresh reads them again", async () => {
    const h = await openLogs();
    await h.serve();
    await h.serve(readFailure());
    assert.ok(shows("Couldn't refresh logs"));
    await h.press("Refresh logs");
    assert.deepEqual(h.asked, { stream: 1, day: 0 });
    assert.deepEqual([shows("Authoritative note 0"), shows("Refreshing"), shows("Couldn't refresh logs")], [true, true, false]);
    assert.equal(document.activeElement?.getAttribute("aria-label"), "Selected run logs");
    await h.serve(readFailure());
    assert.deepEqual([shows("Authoritative note 0"), shows("Couldn't refresh logs")], [true, true]);
  });

  it("reads the day again when the stream has stopped", async () => {
    const h = await openLogs(false);
    await h.serve(readFailure());
    await h.press("Retry");
    assert.deepEqual(h.asked, { stream: 0, day: 1 });
  });

  it("offers no Retry for a run that is gone", async () => {
    const h = await openLogs();
    await h.serve(refused("TARGET_NOT_FOUND", false));
    assert.ok(shows("This run or step no longer exists."));
    assert.equal(buttonNamed("Retry") === undefined, true);
  });
});
