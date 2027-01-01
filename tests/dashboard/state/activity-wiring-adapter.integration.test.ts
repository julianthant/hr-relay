// @vitest-environment jsdom
import { randomUUID } from "node:crypto";
import { deriveSettingsPatchFingerprint } from "../../../src/models/config/settings.js";
import { SettingsCommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { systemClock } from "../../../src/rules/time/clock.js";
import assert from "node:assert/strict";
import { act, createElement, useState } from "react";
import { afterEach, it } from "vitest";
import { DashboardClientError } from "../../../src/dashboard/client/errors.js";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { useActivityWiring } from "../../../src/dashboard/state/activity-wiring-adapter.js";
import { TooltipProvider } from "../../../src/dashboard/ds/ui.js";
import { ActivityReport } from "../../../src/dashboard/surfaces/activity/activity.js";
import { createDashboardAppMount } from "../../support/helpers/dashboard/dashboard-app-mount.js";
import { searchPartitionDay } from "../../../src/models/dashboard/search-calendar.js";
import { shiftDate } from "../../../src/dashboard/surfaces/activity/analytics-model.js";
import { EXECUTOR_EID } from "../../support/helpers/executor-sessions.js";
import { buttonsIn, createRunJourneyWorld } from "../../support/helpers/dashboard/run-journey-world.js";

const world = createRunJourneyWorld();
const screen = createDashboardAppMount();
afterEach(world.cleanup, 60_000);

function section(name: string) {
  const node = document.querySelector<HTMLElement>(`section[aria-label="${name}"]`);
  assert.ok(node, name);
  return node;
}

async function unrelatedUpdate(client: ReturnType<typeof createDashboardClient>) {
  assert.equal((await client.readProfileSession()).state, "active");
  const before = await client.editableSettings();
  const path = "preferences.notifications.failures";
  const leaf = before.sections.flatMap(group => group.leaves).find(item => item.path === path);
  assert.ok(leaf && typeof leaf.effectiveValue === "boolean");
  const patch = { [path]: { set: !leaf.effectiveValue } };
  const result = await client.applySettings(SettingsCommandRequestSchema.parse({
    commandId: randomUUID(), family: "settings", type: "apply-settings", source: "dashboard",
    requestedBy: "local-operator", requestedAt: systemClock.now().toISOString(), target: { expectedRevision: before.revision },
    payload: { settingsSchemaHash: before.settingsSchemaHash, patchFingerprint: deriveSettingsPatchFingerprint(patch), patch },
  }));
  assert.equal(result.state, "applied");
}

async function mountReport(client: ReturnType<typeof createDashboardClient>, today: string, hidden = false) {
  let wire: ReturnType<typeof useActivityWiring>;
  const workflowSources = hidden ? { "person-lookup": "hidden" as const } : undefined;
  function useReport(...inputs: Parameters<typeof useActivityWiring>) {
    wire = useActivityWiring(...inputs);
    return wire;
  }
  function Page() {
    const [range, onRange] = useState("");
    return createElement(ActivityReport, { client, today, range, onRange, useReport, workflowSources });
  }
  await screen.mountSurface(client, createElement(TooltipProvider, null, createElement(Page)));
  return () => wire;
}

const modes = ["unchanged", "changed", "cancelled", "raced", "unchanged with hidden Logs"] as const;
const stale = { code: "ACTIVITY_SNAPSHOT_STALE_OR_SELECTION_MISMATCH", kind: "protocol" };

async function assertStaleDownload(held: Promise<unknown>) {
  const error = await held;
  assert.ok(error instanceof DashboardClientError);
  assert.equal(error.kind, stale.kind);
  assert.equal(error.code, stale.code);
}

async function reportClient(relay: Awaited<ReturnType<typeof world.open>>, mode?: typeof modes[number]) {
  const reads: string[] = [];
  const gate = Promise.withResolvers<void>();
  const download = Promise.withResolvers<void>();
  const csvTokens: (string | null)[] = [];
  let pending: AbortSignal | null | undefined;
  await relay.client.readProfileSession();
  const today = searchPartitionDay(new Date((await relay.client.bootstrap()).serverClock.now));
  const client = createDashboardClient({ baseUrl: relay.origin, fetchImpl: async (url, init) => {
    const request = new URL(url);
    const headers = new Headers(init?.headers);
    headers.set("origin", relay.origin);
    if (mode === "cancelled" && reads.length === 1 && reads[0] === "409" && request.pathname.endsWith("/population")) {
      pending = init?.signal;
      await gate.promise;
    }
    const response = await fetch(url, { ...init, headers });
    if (request.pathname.endsWith("/population.csv")) {
      csvTokens.push(request.searchParams.get("snapshot"));
      await download.promise;
    }
    if (request.pathname.endsWith("/selected")) reads.push(String(response.status));
    if (request.pathname.endsWith("/population")) {
      assert.equal(request.searchParams.get("to"), today);
      if (mode === "raced" && reads.length === 1 && reads[0] === "409") await unrelatedUpdate(relay.client);
      reads.push(request.searchParams.get("from") ?? "");
    }
    return response;
  } });
  await client.readProfileSession();
  await client.bootstrap();
  return { client, today, reads, gate, download, csvTokens, pendingRefresh: () => pending };
}

it("refuses an old export before dispatch and after download when the live selection changes before React renders", async () => {
  const relay = await world.open();
  const { client, today, download, csvTokens } = await reportClient(relay);
  try {
    const current = await mountReport(client, today);
    const { owner, exportCsv } = await relay.waitFor(() => current().exportReady ? current() : undefined, "Analytics");
    const previous = owner.snapshot().value;
    assert.ok(previous);
    const held = exportCsv().then(() => undefined, (error: unknown) => error);
    await relay.waitFor(() => csvTokens[0], "CSV response");
    await unrelatedUpdate(relay.client);
    const next = await relay.client.activityPopulation(previous.snapshot.from, previous.snapshot.to);
    assert.notEqual(next.snapshot.token, previous.snapshot.token);
    await act(async () => {
      owner.accept(next, { browseToken: previous.snapshot.token });
      assert.equal(current().exportCsv, exportCsv);
      const refused = assert.rejects(current().exportCsv(), stale);
      download.resolve();
      await refused;
      await assertStaleDownload(held);
    });
    assert.deepEqual(csvTokens, [previous.snapshot.token]);
    assert.equal(relay.stored.writeIntents(), 0);
  } finally {
    download.resolve();
    await screen.dispose();
  }
}, 180_000);

async function retryHiddenLogs(relay: Awaited<ReturnType<typeof world.open>>, current: Awaited<ReturnType<typeof mountReport>>, reads: string[], recovered: string[]) {
  const { owner } = current();
  const settled = () => {
    const { browse, pending, exportReady } = current();
    if (pending || !exportReady || browse?.state !== "unavailable") return undefined;
    return buttonsIn(section("Analytics runs")).find(button => button.textContent === "Retry");
  };
  const retry = await relay.waitFor(settled, "unavailable Logs after refresh");
  assert.deepEqual(reads, recovered);
  assert.equal(current().pending, false);
  assert.deepEqual(current().browse, { state: "unavailable", reason: "Logs unavailable" });
  assert.match(section("Analytics runs").textContent ?? "", /Logs unavailable/u);
  const fresh = owner.snapshot().value;
  assert.ok(fresh);
  await act(async () => {
    retry.focus();
    retry.click();
  });
  await relay.waitFor(() => reads.length > recovered.length ? settled() : undefined, "unavailable Logs after Retry");
  assert.ok(current().owner === owner);
  assert.ok(owner.snapshot().value === fresh);
  assert.equal(current().pending, false);
  assert.equal(current().exportReady, true);
}

it.each(modes)("checks a stale workflow month once when the selection is %s", async mode => {
  const relay = await world.open();
  const run = async () => relay.ends(await relay.start("person-lookup", {
    mode: "search", crmCheck: true, keepNonHdh: false, includeCrmDates: true, emplId: EXECUTOR_EID,
  }), "done");
  await run();
  const { client, today, reads, gate, download, csvTokens, pendingRefresh } = await reportClient(relay, mode);
  const month = shiftDate(today, -29);
  const hidden = mode === "unchanged with hidden Logs";
  try {
    const current = await mountReport(client, today, hidden);
    await relay.waitFor(() => section("Workflows").querySelector("tbody button"), "workflow");
    const monthOption = section("Workflows").querySelector<HTMLInputElement>('input[value="Last 30 days"]');
    assert.ok(monthOption);
    await act(async () => {
      monthOption.focus();
      monthOption.click();
    });
    assert.ok(monthOption.checked && monthOption.matches(":focus"));
    const expand = await relay.waitFor(() => {
      const workflows = section("Workflows");
      if (workflows.querySelector("[aria-busy=true]")) return undefined;
      return workflows.querySelector<HTMLButtonElement>("tbody button");
    }, "workflow month");
    await act(async () => expand.click());
    if (mode === "changed") await run();
    else await unrelatedUpdate(relay.client);
    reads.length = 0;
    const open = buttonsIn(section("Workflows")).find(button => button.textContent === "Open runs");
    assert.ok(open);
    await act(async () => {
      open.focus();
      open.click();
    });
    if (mode === "cancelled") {
      const pending = await relay.waitFor(pendingRefresh, "refresh started");
      const back = buttonsIn(document).find(button => button.textContent === "Analytics");
      assert.ok(back);
      await act(async () => back.click());
      assert.equal(pending?.aborted, true);
      gate.resolve();
      assert.deepEqual(reads, ["409"]);
      assert.ok(section("Workflows"));
    } else if (mode === "changed" || mode === "raced") {
      const retry = await relay.waitFor(() => buttonsIn(document).find(button => button.textContent === "Retry"), "changed selection");
      assert.match(section("Analytics runs").textContent ?? "", /out of date/u);
      assert.ok(section("Analytics runs").querySelector("tbody") === null);
      const refused = mode === "changed" ? ["409", month] : ["409", month, "409"];
      assert.deepEqual(reads, refused);
      await act(async () => {
        retry.focus();
        retry.click();
      });
      await relay.waitFor(() => section("Analytics runs").querySelectorAll("tbody tr").length === (mode === "changed" ? 2 : 1) || undefined, "explicit retry");
      assert.deepEqual(reads, [...refused, month, "200"]);
    } else {
      const link = await relay.waitFor(() => document.querySelector<HTMLElement>('[aria-label^="Open run for "]'), "Runs");
      const heading = section("Analytics runs").querySelector("h2");
      assert.ok(heading);
      assert.ok(document.activeElement === heading);
      assert.deepEqual(reads, ["409", month, "200"]);
      const { owner, exportCsv } = current();
      const previous = owner.snapshot().value;
      assert.ok(previous);
      const held = exportCsv().then(() => undefined, (error: unknown) => error);
      await relay.waitFor(() => csvTokens[0], "CSV response");
      assert.deepEqual(csvTokens, [previous.snapshot.token]);
      await unrelatedUpdate(relay.client);
      await act(async () => {
        link.focus();
        link.click();
      });
      const recovered = ["409", month, "200", "409", month, "200"];
      if (hidden) {
        await retryHiddenLogs(relay, current, reads, recovered);
        recovered.push("200");
      } else {
        const logs = await relay.waitFor(() => document.querySelector('[aria-label="Selected run logs"]'), "Logs");
        assert.ok(logs);
        assert.ok(document.activeElement === logs);
      }
      assert.deepEqual(reads, recovered);
      assert.ok(current().owner === owner);
      const replacement = owner.snapshot().value;
      assert.ok(replacement);
      assert.ok(replacement.snapshot.authorityGeneration > previous.snapshot.authorityGeneration);
      assert.notEqual(replacement.snapshot.token, previous.snapshot.token);
      download.resolve();
      await assertStaleDownload(held);
      await current().exportCsv();
      assert.deepEqual(csvTokens, [previous.snapshot.token, replacement.snapshot.token]);
      assert.deepEqual(reads, recovered);
    }
    assert.equal(relay.stored.writeIntents(), 0);
  } finally {
    gate.resolve();
    download.resolve();
    await screen.dispose();
  }
}, 180_000);
