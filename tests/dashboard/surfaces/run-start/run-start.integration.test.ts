// @vitest-environment jsdom
import { afterAll, afterEach, describe, it, vi } from "vitest";
import { createProfileFixtureSet } from "../../../support/helpers/admission-fixture.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../../src/models/failures/error-catalog.js";
import { createMountedRerunWorld } from "../../../support/helpers/dashboard/mounted-rerun-world.js";
import assert from "node:assert/strict";
import { act } from "react";
import { PositiveIntSchema } from "../../../../src/rules/identity/ids.js";

const profileFixtures = createProfileFixtureSet();
afterAll(() => profileFixtures.close());

const { setup, text, button, press, reachChecks, checkbox, fill, mount, cleanup } = createMountedRerunWorld(profileFixtures.create);
afterEach(cleanup);

describe("mounted Rerun uses source authority and the ordinary launch host", () => {
  it("a lost response confirms the saved Start without claiming a queued rerun", async () => {
    const h = await setup();
    const source = await h.completeSource();
    await mount(h, source);
    await press("Next");
    h.loseResponse();
    await press("Start live run");
    await vi.waitFor(() => assert.equal(document.querySelector('[role="dialog"]') === null, true), { timeout: 10_000 });
    assert.match(text(), /Start recorded/u);
    assert.doesNotMatch(text(), /Rerun queued|Run started/iu);
    assert.doesNotMatch(text(), /not confirmed|readback|Replay/iu);
    assert.equal(h.finalCommands.length, 1);
    assert.equal(h.queueRoots.length, 2);
  });
  it("a slow Start that the server applies says nothing while it waits and closes as started", async () => {
    const h = await setup(); const source = await h.completeSource(); let release: () => void = () => { throw new Error("release not initialized"); };
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const client = { ...h.client, executeCommand: async (input: unknown) => { const result = await h.client.executeCommand(input); await pending; return result; } };
    await mount(h, source, client); await press("Next");
    await press("Start live run");
    assert.equal(h.queueRoots.length, 2); assert.doesNotMatch(text(), /needs readback/u);
    await act(async () => release());
    assert.equal(document.querySelector('[role="dialog"]') === null, true); assert.doesNotMatch(text(), /needs readback/u);
    assert.equal(window.sessionStorage.length, 0); assert.equal(h.finalCommands.length, 1);
  });
  it("rapid clicks share one envelope and a delayed response cannot overwrite a reopened launch", async () => {
    const h = await setup(); const source = await h.completeSource(); let release: () => void = () => { throw new Error("release not initialized"); };
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const client = { ...h.client, executeCommand: async (input: unknown) => { const result = await h.client.executeCommand(input); await pending; return result; } };
    await mount(h, source, client); await press("Next");
    await reachChecks("Start live run"); await act(async () => { button("Start live run again").click(); button("Start live run again").click(); });
    assert.equal(h.finalCommands.length, 1); assert.equal(h.queueRoots.length, 2);
    await press("Close");
    await press("Rerun source");
    await act(async () => release());
    assert.equal(document.querySelector('[role="dialog"]') !== null, true, "the late reply does not close the reopened dialog");
    assert.doesNotMatch(text(), /Rerun queued|Start recorded|not confirmed|readback|Replay/iu);
    assert.equal(window.sessionStorage.length, 0);
    await press("Next");
    await press("Start live run");
    assert.equal(h.finalCommands.length, 1, "the first run is still active, so no second start is sent");
    assert.equal(h.queueRoots.length, 2);
  });
  it("the started toast is text only", async () => {
    const h = await setup(); const source = await h.completeSource(); await mount(h, source); await press("Next");
    await press("Start live run");
    assert.equal(document.querySelector('[role="dialog"]') === null, true); assert.match(text(), /Rerun queued/u);
    assert.equal([...document.querySelectorAll("button")].some(node => node.textContent === "Open run"), false);
  });
  it("reopening a start after closing with typed input says the draft was kept; an untouched start says nothing", async () => {
    const h = await setup(); await mount(h, undefined);
    await press("Close"); await press("Run workflow"); assert.doesNotMatch(text(), /Draft kept/u);
    const typed = () => { const node = document.querySelector("textarea"); assert.ok(node); return node; };
    await fill(typed(), "10812345"); await press("Close"); await press("Run workflow");
    assert.match(text(), /Draft kept/u); assert.equal(typed().value, "10812345");
  });
  it("a stale source refuses in the mounted launcher before warning navigation or plan allocation", async () => {
    const h = await setup(); const source = await h.completeSource();
    const before = h.authoritySnapshot(); await mount(h, { ...source, version: PositiveIntSchema.parse(source.version - 1) });
    assert.match(text(), /Could not load the earlier run/u);
    assert.doesNotMatch(text(), /source-stale/u);
    assert.equal(button("Retry").disabled, false);
    assert.equal(button("Next").disabled, true);
    assert.equal(h.authoritySnapshot(), before);
  });

  it("confirms only the saved Start when the day omits the exact plan origin", async () => {
    const h = await setup(); const source = await h.completeSource();
    const client = { ...h.client, dashboardDay: async (day: string) => {
      const snapshot = await h.client.dashboardDay(day);
      return { ...snapshot, queueSurfaces: snapshot.queueSurfaces.map(row => ({ ...row,
        session: row.session.state === "present" ? { state: "present" as const, itemScope: "session" as const, sessionId: row.session.sessionId } : row.session })) };
    } };
    await mount(h, source, client); await press("Next");
    await press("Start live run");
    await vi.waitFor(() => assert.equal(document.querySelector('[role="dialog"]') === null, true), { timeout: 10_000 });
    assert.equal(h.queueRoots.length, 2);
    assert.equal(h.finalCommands.length, 1);
    assert.match(text(), /Start recorded/u);
    assert.doesNotMatch(text(), /Rerun queued|Run started/iu);
  });
  for (const replacement of ["client", "actor", "day ABA"] as const) {
    it(`${replacement === "actor" ? "does not close or toast from" : "closes as started from"} a late Start after ${replacement} replacement`, async () => {
      const h = await setup(); const source = await h.completeSource(); let release: (() => void) | undefined;
      const pending = new Promise<void>(resolve => { release = resolve; });
      const client = { ...h.client, executeCommand: async (input: unknown) => {
        const reply = await h.client.executeCommand(input); await pending; return reply;
      } };
      const replaceBinding = await mount(h, source, client);
      await press("Next");
    
      await reachChecks("Start live run"); await act(async () => button("Start live run again").click()); assert.equal(h.finalCommands.length, 1);
      if (replacement === "day ABA") await replaceBinding(client, { requestKey: 1, nowIso: "2026-08-01T17:00:00.000Z" });
      await replaceBinding(replacement === "client" ? { ...client } : client,
        { actorId: replacement === "actor" ? "other-operator" : "local-operator", requestKey: replacement === "day ABA" ? 2 : 0 });
      const finish = release; assert.ok(finish); await act(async () => finish());
      if (replacement === "actor") {
        assert.equal(document.querySelector('[role="dialog"]') !== null, true);
        assert.equal(text().includes("Rerun queued"), false);
        assert.equal(text().includes("Start recorded"), false);
      } else {
        await vi.waitFor(() => assert.equal(document.querySelector('[role="dialog"]') === null, true), { timeout: 10_000 });
        assert.match(text(), /Rerun queued/u);
      }
      assert.equal(window.sessionStorage.length, 0);
      assert.equal(h.finalCommands.length, 1);
      assert.equal(h.queueRoots.length, 2);
    });
  }
  it("offers no way back while the final command is out and publishes its late result", async () => {
    const h = await setup(); const source = await h.completeSource(); let release: (() => void) | undefined;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const client = { ...h.client, executeCommand: async (input: unknown) => { const reply = await h.client.executeCommand(input); await pending; return reply; } };
    await mount(h, source, client); await press("Next");
    
    await reachChecks("Start live run"); await act(async () => button("Start live run again").click());
    assert.equal(button("1 Steps").disabled, true);
    const finish = release; assert.ok(finish); await act(async () => finish());
    await vi.waitFor(() => assert.equal(document.querySelector('[role="dialog"]') === null, true));
    assert.equal(window.sessionStorage.length, 0); assert.equal(h.finalCommands.length, 1);
  });
  it("refuses a final submission without a command binding", async () => {
    const h = await setup(); const source = await h.completeSource(); const replaceBinding = await mount(h, source);
    await replaceBinding(h.client, { bound: false }); await press("Rerun source");
    await press("Next");
    await press("Start live run");
    assert.equal(h.finalCommands.length, 0); assert.equal(window.sessionStorage.length, 0);
    assert.equal(document.querySelector('[role="dialog"]') !== null, true); assert.equal(text().includes(formatErrorCatalogFailure(createErrorCatalogFailure("DASHBOARD_AUTHORITY_REPLACED", {})).text), true, "missing binding shows fixed authority feedback");
  });

  it.each(["sample", "unavailable"] as const)("blocks Start when access is %s despite a ready check", async access => {
    const h = await setup();
    const source = await h.completeSource();
    const replaceBinding = await mount(h, source);
    await press("Next");
    await vi.waitFor(() => assert.equal(button("Start live run").disabled, false));
    await replaceBinding(h.client, { access });
    const start = button("Start live run");
    assert.equal(start.disabled, true);
    await act(async () => start.click());
    assert.equal(h.finalCommands.length, 0);
    assert.equal(window.sessionStorage.length, 0);
  });

  it("a failed readiness check keeps Rerun's Start off", async () => {
    const h = await setup(); const source = await h.completeSource();
    const failing = { state: "present", report: { configFingerprint: "a".repeat(64), descriptorFingerprint: "a".repeat(64), checkedAt: "2026-08-26T21:00:00.000Z", requestedCapabilities: ["dashboard.serve"],
      results: [{ status: "fail", check: "filesystem.health", summary: "Relay is out of disk space.", blocks: ["dashboard.serve"], remediation: "Free up space." }] } };
    const client = { ...h.client, readPreflight: async () => failing } as unknown as typeof h.client;
    await mount(h, source, client); await press("Next");
    for (let wait = 0; wait < 20 && !text().includes("Free up space"); wait += 1) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    assert.ok(text().includes("Free up space"));
    assert.equal(button("Start live run").disabled, true);
    assert.equal(h.finalCommands.length, 0);
  });
});

describe("an explicit launch without a usable command binding", () => {
  const replacedText = formatErrorCatalogFailure(createErrorCatalogFailure("DASHBOARD_AUTHORITY_REPLACED", {})).text;
  const alerted = () => [...document.querySelectorAll('[role="alert"]')].some(node => node.textContent?.includes(replacedText) === true);
  function assertRefusedInPlace(h: Awaited<ReturnType<typeof setup>>) {
    assert.equal(h.finalCommands.length, 0);
    assert.equal(window.sessionStorage.length, 0);
    assert.equal(document.querySelector('[role="dialog"]') !== null, true);
    assert.equal(alerted(), true, `authority alert: ${text()}`);
  }

  it("refuses an explicit new-run Start with the authority alert and keeps the dialog", async () => {
    const h = await setup();
    const replaceBinding = await mount(h, undefined);
    await replaceBinding(h.client, { bound: false });
    await press("Run workflow");
    const box = document.querySelector("textarea");
    assert.ok(box);
    await fill(box, "10812345");
    await press("Next");
    await act(async () => checkbox("Dry run").click());
    await press("Start dry run");
    assertRefusedInPlace(h);
  });

  it("waits for a delayed check and alerts only after the explicit Rerun Start", async () => {
    const h = await setup();
    const source = await h.completeSource();
    const gate = Promise.withResolvers<void>();
    const client = { ...h.client, readPreflight: async (selection: Parameters<typeof h.client.readPreflight>[0]) => {
      await gate.promise;
      return h.client.readPreflight(selection);
    } };
    const replaceBinding = await mount(h, source, client);
    await replaceBinding(client, { bound: false });
    await press("Rerun source");
    await press("Next");
    assert.equal(button("Start live run").disabled, true);
    await act(async () => gate.resolve());
    for (let wait = 0; wait < 300 && button("Start live run").disabled; wait += 1) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    assert.equal(alerted(), false);
    assert.equal(h.finalCommands.length, 0);
    assert.equal(window.sessionStorage.length, 0);
    await press("Start live run");
    assertRefusedInPlace(h);
  });
});
