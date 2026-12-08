import { AssistantTransportRequestSchema, clientDoor, send, withServedAssistant, type ServedAssistantFixture } from "../../../../support/helpers/backend/served-assistant.js";
import { editScenarios } from "../../../assistant/scenarios/applied-edits.js";
import { AssistantM1RespondEnvelopeSchema } from "../../../../../src/models/dashboard/assistant.js";
import { replyText } from "../../../../../src/dashboard/surfaces/assistant/assistant-reply-parts-model.js";
import { AssistantHistoryResultSchema } from '../../../../../src/models/dashboard/assistant.js';
import { z } from "zod";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { it, onTestFinished } from "vitest";
import { ASSISTANT_FAILURES } from "../../../../../src/models/dashboard/assistant.js";
import { completedResponseStream } from "../../../../support/helpers/chatgpt-response-stream.js";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { IsoInstantSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../../../../src/rules/identity/ids.js";
import { assertEditBudget, measureWithoutNavigation, readFixtureAuthority, seedAssistantReadRun } from "./compose.assistant-harness.js";

const privateName = "Synthetic private workbook";

async function runEditScenarios({ context, transport, origin, clock }: ServedAssistantFixture, from: number, to: number) {
  const client = createDashboardClient({ baseUrl: origin });
  const db = context.database, libraryId = randomUUID(), at = IsoInstantSchema.parse(clock.now().toISOString());
  const privateCell = "Synthetic private cell value ".repeat(320);
  db.authority.workbooks.create({ libraryId, version: 1, createdAt: at, savedAt: at,
    workbook: { name: privateName, libraryId, themes: {}, hasFormulas: false, sheets: [{
      id: "worksheet", name: "Sheet", width: 1, hidden: [],
      rows: [{ id: "heading", cells: [{ value: "Header" }] }, { id: "row", cells: [{ value: privateCell }] }],
    }] } });
  const renameWorkbook = (name: string) => {
    const entry = db.authority.workbooks.catalog().find(row => row.libraryId === libraryId);
    assert.ok(entry);
    db.authority.workbooks.libraryAction(libraryId, { operationId: randomUUID(), expectedVersion: entry.version,
      expectedRevision: entry.state.revision, change: { kind: "rename", name } }, at);
  };
  const since = at, initialVersion = db.authority.workbooks.read(libraryId)?.version;
  assert.equal(initialVersion, 1);
  if (from > 3) renameWorkbook("Autumn tracker");
  let applied = 0;
  for (const [offset, scenario] of editScenarios.slice(from, to).entries()) {
    const index = from + offset;
    const calls = [...scenario.calls];
    const nameBefore = db.authority.workbooks.read(libraryId)?.workbook.name;
    const measured: number[] = [];
    const settingsBefore = db.authority.settingsCurrent.get();
    const linkBefore = db.authority.workbooks.catalog().find(row => row.libraryId === libraryId)?.metadata.sharePoint;
    transport.setResponse(init => {
      assert.ok(typeof init.body === "string");
      const request = AssistantTransportRequestSchema.parse(JSON.parse(init.body));
      measured.push(measureWithoutNavigation(init.body, request));
      for (const value of [privateName, privateCell.slice(0, 200), libraryId]) assert.ok(!init.body.includes(value));
      if ("maskedSource" in scenario) {
        assert.ok(!init.body.includes(scenario.maskedSource));
        assert.ok(init.body.includes("[redacted email]"));
      }
      if ("changeWorkbookAfterRead" in scenario && measured.length === 2) renameWorkbook("Autumn tracker");
      const call = calls.shift();
      assert.ok(call, "the provider was called after the edit settled");
      assert.ok(request.tools[0]?.tools.some(tool => tool.name === call.tool));
      return new Response(completedResponseStream([{ type: "function_call", namespace: "relay", name: call.tool,
        call_id: String(measured.length), arguments: JSON.stringify(call.args), status: "completed" }],
      request.model, `resp_edit_${String(index)}_${String(measured.length)}`), { headers: { "Content-Type": "text/event-stream" } });
    });
    const conversationId = randomUUID(), messageId = randomUUID();
    assert.equal(AssistantHistoryResultSchema.parse(await client.assistantHistoryWrite?.({ operation: "create", conversationId, title: "Edit scenario" })).state, "saved");
    const message = { conversationId, expectedRevision: 1, messageId, message: scenario.message };
    const envelope = AssistantM1RespondEnvelopeSchema.parse(await client.assistantRespond(message));
    assert.equal(calls.length, 0);
    assertEditBudget(measured, scenario.calls.length, scenario);
    const edits = db.authority.assistantAppliedEdits.list(since);
    if ("refusal" in scenario) {
      assert.ok(envelope.kind === "result" && envelope.result.state === "no-reply", JSON.stringify(envelope));
      assert.equal(envelope.result.reason, scenario.refusal);
      assert.equal(edits.length, applied);
      assert.deepEqual(db.authority.settingsCurrent.get(), settingsBefore);
      assert.deepEqual(db.authority.workbooks.catalog().find(row => row.libraryId === libraryId)?.metadata.sharePoint, linkBefore);
      assert.equal(db.authority.workbooks.read(libraryId)?.workbook.name,
        "changeWorkbookAfterRead" in scenario ? "Autumn tracker" : nameBefore);
      continue;
    }
    assert.ok(envelope.kind === "result" && envelope.result.state === "answered", JSON.stringify(envelope));
    const rows = envelope.result.reply.parts;
    assert.equal(rows.length, 1);
    const part = rows[0], edit = edits.find(row => row.turn.messageId === messageId);
    assert.ok(part?.kind === "text" && part.editId !== undefined && edit !== undefined);
    assert.equal(part.editId, edit.id);
    assert.equal(edit.actorId, "local-operator");
    const value = part.runs.find(run => run.kind === "value");
    assert.ok(value?.kind === "value" && value.previous !== undefined);
    if ("expectedLink" in scenario) {
      assert.ok(edit.details.kind === "spreadsheets" && edit.details.command === "link");
      const linked = db.authority.workbooks.catalog().find(row => row.libraryId === libraryId)?.metadata;
      assert.equal(linked?.sharePoint?.url, scenario.expectedLink);
      assert.deepEqual(edit.details.next, linked);
      assert.equal(value.value, scenario.expectedLink);
    } else if ("expectedName" in scenario) {
      assert.ok(edit.details.kind === "spreadsheets" && edit.details.command === "rename");
      assert.equal(edit.details.next, scenario.expectedName);
      assert.equal(value.value, scenario.expectedName);
      assert.equal(db.authority.workbooks.read(libraryId)?.workbook.name, scenario.expectedName);
    } else if (index === 0) {
      assert.equal(value.previous, privateName);
      assert.equal(value.value, "Summer tracker");
      assert.equal(db.authority.workbooks.read(libraryId)?.workbook.name, "Summer tracker");
    } else if (edit.details.kind === "spreadsheets" && edit.details.location.kind === "cell") {
      assert.ok(privateCell.length > 8000);
      assert.equal(edit.details.prior, privateCell);
      assert.equal(edit.details.next, "Reviewed");
      assert.ok(value.previous.endsWith("…") && privateCell.startsWith(value.previous.slice(0, -1)));
      assert.equal(value.value, "Reviewed");
      assert.equal(db.authority.workbooks.read(libraryId)?.workbook.sheets[0]?.rows[1]?.cells[0]?.value, "Reviewed");
    } else {
      assert.equal(value.value, "Off");
      const settings = await client.editableSettings();
      const leaves = settings.sections.flatMap(section => section.leaves);
      const headless = leaves.find(leaf => leaf.path === "browser.headless");
      assert.ok(headless);
      assert.equal(headless.label, "Headless browser");
      assert.equal(part.runs[0]?.kind === "plain" && part.runs[0].text, `Changed ${headless.label} to `);
      const reply = replyText(rows);
      for (const leaf of leaves) assert.ok(!reply.includes(leaf.path), `Internal setting path in reply: ${leaf.path}`);
      assert.ok(edit.details.kind === "settings" && edit.details.path === headless.path);
      assert.equal(db.authority.settingsCurrent.get()?.settings.browser?.headless, false);
      assert.ok(db.authority.commandAudits.findByCommand(edit.id));
    }
    const repeated = AssistantM1RespondEnvelopeSchema.parse(await client.assistantRespond(message));
    assert.equal(repeated.kind, "delivery");
    assert.equal(db.authority.assistantAppliedEdits.list(since).length, ++applied);
  }
  return client;
}

it("applies spreadsheet and settings edits in the accepted turn, keeps values local and refuses unsafe or stale edits", async () => {
  await withServedAssistant(async fixture => {
    const client = await runEditScenarios(fixture, 0, 6);
    const activity = await client.assistantActivity?.();
    assert.ok(activity?.rows.some(row => row.label === "Renamed the spreadsheet"));
    assert.ok(activity?.rows.some(row => row.label === "Changed Headless browser"));
  });
});

it.each([
  { guard: "questions and substituted targets", from: 6, to: 12 },
  { guard: "link punctuation, quoted names and long cells", from: 12, to: editScenarios.length },
])("holds served edits to the operator's words for $guard", async ({ from, to }) => {
  await withServedAssistant(async fixture => { await runEditScenarios(fixture, from, to); });
});

it("requires an operator notification change request and restores the prior notification value on undo", async () => {
  await withServedAssistant(async fixture => {
    const { context, transport, origin, clock } = fixture;
    const { run } = seedAssistantReadRun(fixture);
    const db = context.database, authority = db.authority;
    const at = clock.now().toISOString(), notificationId = randomUUID();
    const title = "Synthetic private notification", summary = "Synthetic private notification detail";
    const olderId = randomUUID();
    const notice = authority.notifications.create({ notificationId, actorId: LOCAL_OPERATOR_ACTOR_ID,
      dedupeFingerprint: "d".repeat(64), trigger: "failed", channel: "ping", status: "unread", snooze: { state: "not-snoozed" },
      title, summary, links: [{ kind: "run", runId: run.envelope.runId }], count: 1, lastSeenAt: at, version: 1, createdAt: at, updatedAt: at }).record;
    const door = clientDoor(createDashboardClient({ baseUrl: origin }));
    const commandIds = () => readFixtureAuthority(context, database =>
      database.prepare("SELECT id FROM commands WHERE family='notification' ORDER BY id").all().map(row => z.string().parse(row.id)));
    async function request(message: string, source: string | null, rowIndex = 0) {
      let calls = 0;
      transport.setResponse(init => {
        assert.ok(typeof init.body === "string");
        for (const value of [notificationId, olderId, title, summary]) assert.ok(!init.body.includes(value));
        const modelRequest = AssistantTransportRequestSchema.parse(JSON.parse(init.body));
        const output = modelRequest.input.at(-1);
        let name = "list_notifications", args: unknown = { unreadOnly: false };
        if (calls++ === 1) {
          assert.ok(output !== undefined && "type" in output && output.type === "function_call_output");
          const listed = z.object({ items: z.array(z.object({ note: z.string(), trigger: z.string(), state: z.string() })) }).parse(JSON.parse(output.output));
          const row = listed.items.filter(item => item.trigger === "failed")[rowIndex];
          assert.ok(row && row.state === "unread");
          name = "change_notifications";
          args = { note: row.note, state: "read", source };
        }
        return new Response(completedResponseStream([{ type: "function_call", namespace: "relay", name,
          call_id: String(calls), arguments: JSON.stringify(args), status: "completed" }], modelRequest.model, `resp_notice_${String(calls)}`),
        { headers: { "Content-Type": "text/event-stream" } });
      });
      const result = await send(door, { message });
      assert.equal(calls, 2);
      return result;
    }
    const before = commandIds();
    for (const [message, source] of [["List my read and unread notifications.", "read"],
      ["Mark the notification as read.", null], ["Mark the read notification as unread.", "read"],
      ["Mark the notification as not read.", "read"]] as const) {
      assert.deepEqual(await request(message, source), { state: "refused", code: "ASSISTANT_VALUE_NEEDS_SOURCE",
        message: ASSISTANT_FAILURES.ASSISTANT_VALUE_NEEDS_SOURCE });
      assert.deepEqual(authority.notifications.get(notificationId), notice);
      assert.deepEqual(authority.assistantAppliedEdits.list(at), []);
      assert.deepEqual(commandIds(), before);
    }
    const olderAt = new Date(Date.parse(at) - 60_000).toISOString();
    const older = authority.notifications.create({ ...notice, notificationId: olderId, dedupeFingerprint: "e".repeat(64),
      lastSeenAt: olderAt, createdAt: olderAt, updatedAt: olderAt }).record;
    assert.deepEqual(await request("Mark the newest notification as read.", "read", 1),
      { state: "refused", code: "ASSISTANT_VALUE_NEEDS_SOURCE", message: ASSISTANT_FAILURES.ASSISTANT_VALUE_NEEDS_SOURCE });
    assert.deepEqual(authority.notifications.get(notificationId), notice);
    assert.deepEqual(authority.notifications.get(olderId), older);
    assert.deepEqual(authority.assistantAppliedEdits.list(at), []);
    assert.deepEqual(commandIds(), before);
    assert.deepEqual(await request("Please mark the newest notification as read.", "read"), { state: "answered", text: "Changed the notification to read." });
    assert.deepEqual(authority.notifications.get(olderId), older);
    const [edit, extra] = authority.assistantAppliedEdits.list(at);
    assert.ok(edit?.details.kind === "notifications" && extra === undefined);
    assert.equal(edit.details.notificationId, notificationId);
    assert.deepEqual([edit.details.command, edit.details.prior.status, edit.details.next.status, edit.details.revision], ["notification-read", "unread", "read", 2]);
    assert.ok(edit.source?.kind === "operator" && edit.source.messageId === edit.turn.messageId);
    assert.deepEqual(authority.notifications.get(notificationId), { ...notice, status: "read", version: 2 });
    const audit = authority.commandAudits.findByCommand(edit.id);
    assert.deepEqual([audit?.request.source, audit?.request.requestedBy], ["assistant", LOCAL_OPERATOR_ACTOR_ID]);
    assert.deepEqual(commandIds(), [...before, edit.id].sort());

    const measured: number[] = [];
    const undo = async (message: string, token: string) => {
      let calls = 0;
      transport.setResponse(init => {
        assert.ok(typeof init.body === "string");
        for (const value of [notificationId, olderId, title, summary]) assert.ok(!init.body.includes(value));
        const modelRequest = AssistantTransportRequestSchema.parse(JSON.parse(init.body)), index = calls++;
        measured.push(measureWithoutNavigation(init.body, modelRequest));
        const name = index === 0 ? "list_today_edits" : "undo_edit", args = index === 0 ? {} : { edit: token };
        return new Response(completedResponseStream([{ type: "function_call", namespace: "relay", name,
          call_id: String(calls), arguments: JSON.stringify(args), status: "completed" }], modelRequest.model, `resp_notice_undo_${String(calls)}`),
        { headers: { "Content-Type": "text/event-stream" } });
      });
      const result = await send(door, { message });
      assert.equal(calls, 2);
      return result;
    };
    assert.deepEqual(await undo("Undo the notification change.", "[[U1.g1]]"),
      { state: "answered", text: "Changed the notification back: unread." });
    assert.deepEqual(authority.notifications.get(notificationId), { ...notice, version: 3 });
    const reversal = authority.assistantAppliedEdits.list(at).find(row => row.id !== edit.id);
    assert.ok(reversal?.details.kind === "notifications");
    assert.deepEqual(reversal.details.next, edit.details.prior);
    assert.equal(authority.commandAudits.findByCommand(reversal.id)?.request.type, "notification-unread");
    assert.deepEqual(authority.notifications.get(olderId), older);
    assertEditBudget(measured, 2, { name: "Undo a notification change", largestRequest: 4_900, total: 9_800 });
  });
});

it("restores the previous settings override, refuses to revert the original twice, and can undo the reversal", async () => {
  await withServedAssistant(async ({ context, transport, origin, clock }) => {
    const client = createDashboardClient({ baseUrl: origin }), authority = context.database.authority;
    const conversationId = randomUUID(), at = clock.now().toISOString(), initial = authority.settingsCurrent.get()?.settings.browser?.headless;
    assert.equal(AssistantHistoryResultSchema.parse(await client.assistantHistoryWrite?.({
      operation: "create", conversationId, title: "Setting undo",
    })).state, "saved");
    let revision = 1;
    const respond = async (message: string, calls: readonly { name: string; args: object }[]) => {
      let index = 0;
      transport.setResponse(init => {
        assert.ok(typeof init.body === "string");
        const modelRequest = AssistantTransportRequestSchema.parse(JSON.parse(init.body)), call = calls[index++];
        assert.ok(call);
        return new Response(completedResponseStream([{ type: "function_call", namespace: "relay", name: call.name,
          call_id: String(index), arguments: JSON.stringify(call.args), status: "completed" }], modelRequest.model, `resp_setting_${String(index)}`),
        { headers: { "Content-Type": "text/event-stream" } });
      });
      const result = AssistantM1RespondEnvelopeSchema.parse(await client.assistantRespond({
        conversationId, expectedRevision: revision, message, messageId: randomUUID(),
      }));
      assert.ok(result.kind === "result" && result.receipt !== undefined);
      assert.equal(index, calls.length);
      revision = result.receipt.revision;
      return result.result;
    };
    const changed = initial !== false ? false : true, word = changed ? "on" : "off";
    const set = await respond(`Turn headless browser mode ${word}.`, [
      { name: "read_settings", args: { key: "browser.headless" } },
      { name: "change_settings", args: { key: "browser.headless", operation: changed ? "enable" : "disable", source: word } },
    ]);
    assert.equal(set.state, "answered");
    const list = { name: "list_today_edits", args: {} };
    const undo = (number: number) => ({ name: "undo_edit", args: { edit: `[[U${String(number)}.g1]]` } });
    assert.equal((await respond("Undo the setting change.", [list, undo(1)])).state, "answered");
    const restored = authority.settingsCurrent.get();
    assert.equal(restored?.settings.browser?.headless, initial);
    const replay = await respond("Undo edit 1.", [list, undo(1)]);
    assert.ok(replay.state === "no-reply");
    assert.equal(replay.reason, "ASSISTANT_UNDO_STALE");
    assert.deepEqual(authority.settingsCurrent.get(), restored);
    assert.equal(authority.assistantAppliedEdits.list(at).length, 2);
    assert.equal((await respond("Undo the setting change.", [{ name: "list_today_edits", args: {} },
      { name: "undo_edit", args: { edit: "[[U2.g1]]" } }])).state, "no-reply");
    assert.equal((await respond("Undo edit 2.", [list, undo(2)])).state, "answered");
    assert.equal(authority.settingsCurrent.get()?.settings.browser?.headless, changed);
    assert.equal(authority.assistantAppliedEdits.list(at).length, 3);
  });
});

it("abandons a served assistant fixture while its body is still running", async () => {
  await new Promise<void>((reached, failed) => {
    void withServedAssistant(() => {
      reached();
      return new Promise<never>(() => undefined);
    }).catch(failed);
  });
});

it("serves the next case after an abandoned fixture", async () => {
  await withServedAssistant(({ origin }) => {
    assert.ok(origin);
    return Promise.resolve();
  });
});

it("releases a fixture whose setup throws after taking global fetch", async () => {
  const originalFetch = globalThis.fetch;
  const failure = new Error("synthetic setup failure");
  await assert.rejects(withServedAssistant(() => Promise.resolve(), undefined, undefined, () => { throw failure; }),
    error => error === failure);
  assert.equal(globalThis.fetch, originalFetch);
  await withServedAssistant(() => Promise.resolve());
});

let interruptedBodyRan = false;

it("finishes a case while its fixture is still being set up", async () => {
  await new Promise<void>((reached, failed) => {
    void withServedAssistant(() => {
      interruptedBodyRan = true;
      return Promise.resolve();
    }, undefined, undefined, () => { reached(); }).catch(failed);
  });
});

it("serves the next case after an interrupted setup without running the abandoned body", async () => {
  assert.equal(interruptedBodyRan, false);
  await withServedAssistant(() => Promise.resolve());
});

let inFlightReleaseCompleted = false;

it("finishes a case while its fixture release is in flight", async () => {
  await new Promise<void>((reached, failed) => {
    void withServedAssistant(({ transport }) => {
      const cleanup = transport.cleanup;
      transport.cleanup = async () => {
        reached();
        await delay(500);
        await cleanup();
        inFlightReleaseCompleted = true;
      };
      return Promise.resolve();
    }).catch(failed);
  });
});

it("starts the next case only after the in-flight release completed", async () => {
  assert.equal(inFlightReleaseCompleted, true);
  await withServedAssistant(() => Promise.resolve());
});

const pendingReadiness = { bodyRan: false, teardownStarted: false, readsDuringTeardown: 0 };

it("finishes a case while its fixture readiness is pending", async () => {
  await new Promise<void>((reached, failed) => {
    void withServedAssistant(() => {
      pendingReadiness.bodyRan = true;
      return Promise.resolve();
    }, undefined, undefined, (_context, _clock, replaceReadiness) => {
      onTestFinished(() => { pendingReadiness.teardownStarted = true; });
      replaceReadiness(() => {
        if (!pendingReadiness.teardownStarted) { reached(); return false; }
        pendingReadiness.readsDuringTeardown += 1;
        return true;
      });
    }).catch(failed);
  });
});

it("serves the next case after pending readiness without reading it again or running the abandoned body", async () => {
  await withServedAssistant(() => Promise.resolve());
  assert.deepEqual(pendingReadiness, { bodyRan: false, teardownStarted: true, readsDuringTeardown: 0 });
});
