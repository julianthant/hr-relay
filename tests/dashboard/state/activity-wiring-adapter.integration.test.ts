// @vitest-environment jsdom
import { randomUUID } from "node:crypto";
import { deriveSettingsPatchFingerprint } from "../../../src/models/config/settings.js";
import { SettingsCommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { systemClock } from "../../../src/rules/time/clock.js";
import assert from "node:assert/strict";
import { act, createElement, useState } from "react";
import { afterEach, it } from "vitest";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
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

it.each(["unchanged", "changed", "cancelled", "raced"] as const)("checks a stale workflow month once when the selection is %s", async mode => {
  const relay = await world.open();
  const run = async () => relay.ends(await relay.start("person-lookup", {
    mode: "search", crmCheck: true, keepNonHdh: false, includeCrmDates: true, emplId: EXECUTOR_EID,
  }), "done");
  await run();
  const reads: string[] = [];
  const gate = Promise.withResolvers<void>();
  let pending: AbortSignal | null | undefined;
  await relay.client.readProfileSession();
  const today = searchPartitionDay(new Date((await relay.client.bootstrap()).serverClock.now));
  const client = createDashboardClient({ baseUrl: relay.origin, fetchImpl: async (url, init) => {
    const request = new URL(url);
    const headers = new Headers(init?.headers);
    headers.set("origin", relay.origin);
    if (mode === "cancelled" && reads.length === 1 && request.pathname.endsWith("/population")) {
      pending = init?.signal;
      await gate.promise;
    }
    const response = await fetch(url, { ...init, headers });
    if (request.pathname.endsWith("/selected")) reads.push(String(response.status));
    if (request.pathname.endsWith("/population")) {
      assert.equal(request.searchParams.get("to"), today);
      if (mode === "raced" && reads.length === 1) await unrelatedUpdate(relay.client);
      reads.push(request.searchParams.get("from") ?? "");
    }
    return response;
  } });
  await client.readProfileSession();
  await client.bootstrap();
  const month = shiftDate(today, -29);
  function Page() {
    const [range, onRange] = useState("");
    return createElement(ActivityReport, { client, today, range, onRange });
  }
  try {
    await screen.mountSurface(client, createElement(TooltipProvider, null, createElement(Page)));
    await relay.waitFor(() => section("Workflows").querySelector("tbody button"), "workflow");
    const monthOption = section("Workflows").querySelector<HTMLInputElement>('input[value="Last 30 days"]');
    assert.ok(monthOption);
    await act(async () => { monthOption.focus(); monthOption.click(); });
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
    await act(async () => { open.focus(); open.click(); });
    if (mode === "cancelled") {
      await relay.waitFor(() => pending || undefined, "refresh started");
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
      assert.equal(section("Analytics runs").querySelector("tbody"), null);
      const refused = mode === "changed" ? ["409", month] : ["409", month, "409"];
      assert.deepEqual(reads, refused);
      await act(async () => { retry.focus(); retry.click(); });
      await relay.waitFor(() => section("Analytics runs").querySelectorAll("tbody tr").length === (mode === "changed" ? 2 : 1) || undefined, "explicit retry");
      assert.deepEqual(reads, [...refused, month, "200"]);
    } else {
      const link = await relay.waitFor(() => document.querySelector<HTMLElement>('[aria-label^="Open run for "]'), "Runs");
      assert.equal(document.activeElement, section("Analytics runs").querySelector("h2"));
      assert.deepEqual(reads, ["409", month, "200"]);
      await unrelatedUpdate(relay.client);
      await act(async () => { link.focus(); link.click(); });
      const logs = await relay.waitFor(() => document.querySelector('[aria-label="Selected run logs"]'), "Logs");
      assert.equal(document.activeElement, logs);
      assert.deepEqual(reads, ["409", month, "200", "409", month, "200"]);
    }
    assert.equal(relay.stored.writeIntents(), 0);
  } finally {
    gate.resolve();
    await screen.dispose();
  }
}, 180_000);
