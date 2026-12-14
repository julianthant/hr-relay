import { AssistantTransportRequestSchema, withServedAssistant } from "../../../../support/helpers/backend/served-assistant.js";
import { undoEditScenarios, undoWorkbookScenarios } from "../../../assistant/scenarios/undo-edits.js";
import { AssistantAcceptedTurnSchema, AssistantM1RespondEnvelopeSchema } from "../../../../../src/models/dashboard/assistant.js";
import { encodeEditableWorkbook } from "../../../../../src/models/dashboard/workbooks.js";
import { AssistantHistoryResultSchema } from '../../../../../src/models/dashboard/assistant.js';
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "vitest";
import { ASSISTANT_FAILURES } from "../../../../../src/models/dashboard/assistant.js";
import { completedResponseStream } from "../../../../support/helpers/chatgpt-response-stream.js";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { IsoInstantSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../../../../src/rules/identity/ids.js";
import { assertEditBudget, measureWithoutNavigation } from "./compose.assistant-harness.js";

it.each(undoEditScenarios)("$name within the assistant budget", async scenario => {
  await withServedAssistant(async ({ context, transport, origin, clock }) => {
    const client = createDashboardClient({ baseUrl: origin }), db = context.database;
    const libraryId = randomUUID(), conversationId = randomUUID(), at = IsoInstantSchema.parse(clock.now().toISOString());
    const workbook = { name: "Separations tracker", libraryId, themes: {}, hasFormulas: false, sheets: [{
      id: "worksheet", name: "Sheet", width: 1, hidden: [],
      rows: [{ id: "heading", cells: [{ value: "Header" }] }, { id: "row", cells: [{ value: "04/23/2031" }] }],
    }] };
    db.authority.workbooks.create({ libraryId, version: 1, createdAt: at, savedAt: at, workbook });
    const saved = () => {
      const row = db.authority.workbooks.read(libraryId);
      assert.ok(row);
      return row;
    };
    assert.equal(AssistantHistoryResultSchema.parse(await client.assistantHistoryWrite?.({
      operation: "create", conversationId, title: "Undo scenario",
    })).state, "saved");
    const measured: number[] = [];
    const send = async (message: string, expectedRevision: number, calls: readonly { tool: string; args: object }[], beforeLast?: () => void) => {
      let step = 0;
      transport.setResponse(init => {
        assert.ok(typeof init.body === "string");
        const request = AssistantTransportRequestSchema.parse(JSON.parse(init.body));
        measured.push(measureWithoutNavigation(init.body, request));
        const call = calls[step++];
        assert.ok(call);
        assert.ok(request.tools[0]?.tools.some(tool => tool.name === call.tool));
        assert.ok(!init.body.includes(libraryId));
        assert.ok(!init.body.includes("04/23/2031"));
        if (step === calls.length) beforeLast?.();
        return new Response(completedResponseStream([{ type: "function_call", namespace: "relay", name: call.tool,
          call_id: String(measured.length), arguments: JSON.stringify(call.args), status: "completed" }], request.model,
        `resp_undo_${String(measured.length)}`), { headers: { "Content-Type": "text/event-stream" } });
      });
      const envelope = AssistantM1RespondEnvelopeSchema.parse(await client.assistantRespond({
        conversationId, expectedRevision, message, messageId: randomUUID(),
      }));
      assert.equal(step, calls.length);
      assert.ok(envelope.kind === "result" && envelope.receipt !== undefined);
      return { result: envelope.result, receipt: envelope.receipt };
    };
    const edited = await send('Set the only spreadsheet worksheet 1, row 2, column 1 to "04/24/2031".', 1, [
      { tool: "read_spreadsheets", args: { view: "list", sheet: null, limit: 5 } },
      { tool: "change_spreadsheet", args: { change: { action: "set-cell", sheet: "[[S1.g1]]", worksheet: 1, row: 2, column: 1,
        format: "text", source: "04/24/2031" } } },
    ]);
    assert.equal(edited.result.state, "answered");
    assert.equal(saved().workbook.sheets[0]?.rows[1]?.cells[0]?.value, "04/24/2031");
    const undone = await send("Undo the tracker change.", edited.receipt.revision, [
      { tool: "list_today_edits", args: {} }, { tool: "undo_edit", args: { edit: "[[U1.g1]]" } },
    ], () => {
      if (scenario.laterValue === null) return;
      const current = structuredClone(saved()), cell = current.workbook.sheets[0]?.rows[1]?.cells[0];
      assert.ok(cell);
      cell.value = scenario.laterValue;
      db.authority.workbooks.save({ ...current, version: current.version + 1 }, current.version);
    });
    assert.equal(saved().workbook.sheets[0]?.rows[1]?.cells[0]?.value, scenario.expectedValue);
    assert.equal(saved().version, 3);
    const edits = db.authority.assistantAppliedEdits.list(at);
    if (scenario.laterValue === null) {
      assert.ok(undone.result.state === "answered");
      const [part] = undone.result.reply.parts;
      assert.ok(part?.kind === "text" && part.editId !== undefined);
      assert.deepEqual(part.runs, [
        { kind: "plain", text: "Changed Separations tracker, worksheet 1, row 2, column 1 back: " },
        { kind: "value", previous: "04/24/2031", value: "04/23/2031" },
        { kind: "plain", text: "." },
      ]);
      assert.ok((await client.assistantActivity?.())?.rows.some(row => row.id === part.editId));
      assert.equal(edits.length, 2);
    } else {
      assert.ok(undone.result.state === "no-reply");
      assert.equal(undone.result.reason, "ASSISTANT_UNDO_STALE");
      assert.equal(ASSISTANT_FAILURES[undone.result.reason], "Not undone: changed since.");
      assert.equal(edits.length, 1);
    }
    assertEditBudget(measured, 4, scenario);
  });
});

it.each(undoWorkbookScenarios)("$name within the assistant budget", async scenario => {
  await withServedAssistant(async ({ context, transport, origin, clock }) => {
    const client = createDashboardClient({ baseUrl: origin });
    const { workbooks, assistantAppliedEdits } = context.database.authority;
    const at = IsoInstantSchema.parse(clock.now().toISOString()), libraryId = randomUUID(), conversationId = randomUUID();
    const workbook = { name: "Synthetic tracker", libraryId, themes: {}, hasFormulas: false, sheets: [{
      id: "worksheet", name: "Sheet", width: 1, hidden: [],
      rows: [{ id: "heading", cells: [{ value: "Header" }] }, { id: "row", cells: [{ value: "Original contents" }] }],
    }] };
    workbooks.create({ libraryId, version: 1, createdAt: at, savedAt: at, workbook });
    const entry = () => {
      const saved = workbooks.catalog().find(row => row.libraryId === libraryId);
      assert.ok(saved);
      return saved;
    };
    const conversation = await client.assistantHistoryWrite?.({ operation: "create", conversationId, title: "Undo spreadsheet contents" });
    assert.equal(conversation?.state, "saved");
    const measured: number[] = [];
    const respond = async (message: string, expectedRevision: number, calls: readonly { tool: string; args: object }[],
      { attachments, beforeLast }: { attachments?: string[]; beforeLast?: () => void }) => {
      let step = 0;
      const messageId = randomUUID();
      transport.setResponse(init => {
        assert.ok(typeof init.body === "string");
        const request = AssistantTransportRequestSchema.parse(JSON.parse(init.body));
        for (const value of [libraryId, "Original contents", "Attachment contents"]) assert.ok(!init.body.includes(value));
        measured.push(measureWithoutNavigation(init.body, request));
        const call = calls[step++];
        assert.ok(call && request.tools[0]?.tools.some(tool => tool.name === call.tool));
        if (step === calls.length) beforeLast?.();
        return new Response(completedResponseStream([{ type: "function_call", namespace: "relay", name: call.tool,
          call_id: String(measured.length), arguments: JSON.stringify(call.args), status: "completed" }], request.model,
        `resp_undo_workbook_${String(measured.length)}`), { headers: { "Content-Type": "text/event-stream" } });
      });
      const response = AssistantM1RespondEnvelopeSchema.parse(await client.assistantRespond({ conversationId, messageId,
        expectedRevision, message, ...(attachments === undefined ? {} : { attachments }) }));
      assert.equal(step, calls.length);
      assert.ok(response.kind === "result" && response.receipt !== undefined);
      return { ...response, messageId, revision: response.receipt.revision };
    };
    const readSheet = { tool: "read_spreadsheets", args: { view: "list", sheet: null, limit: 5 } };
    const prior = entry(), priorWorkbook = workbooks.read(libraryId)?.workbook;
    let editId: string, historyRevision = 1;
    if (scenario.kind === "historical") {
      editId = randomUUID();
      const saved = workbooks.operation(libraryId, { operationId: editId, at, source: { kind: "operator" }, change: {
        kind: "save", expectedVersion: prior.version, workbook: encodeEditableWorkbook({ ...workbook, sheets: [{
          id: "attachment", name: "Sheet", width: 1, hidden: [], rows: [{ id: "first", cells: [{ value: "Attachment contents" }] }],
        }] }),
      } });
      assert.equal(saved.state, "applied");
      assistantAppliedEdits.insert({ id: editId, actorId: LOCAL_OPERATOR_ACTOR_ID, committedAt: at,
        turn: AssistantAcceptedTurnSchema.parse({ conversationId: randomUUID(), messageId: randomUUID(),
          profileId: context.admission.profileBinding.profileId, epoch: 1, acceptedAt: at, ordinal: 1, acceptedRevision: 2, proposalAnswer: null }),
        label: "Replaced contents of Synthetic tracker", details: { kind: "spreadsheets", command: "prior-unproved", libraryId,
          location: { kind: "workbook" }, ownerRevision: { version: entry().version, revision: entry().state.revision },
          prior: prior.version, next: saved.version, attachment: { id: randomUUID(), sha256: "f".repeat(64) } } });
    } else {
      const applyAttachment = async () => {
        const sheet = "[[S1.g1]]";
        const file = { name: "synthetic.csv", mediaType: "text/csv", bytes: new TextEncoder().encode("Header\nAttachment contents\n") };
        const staged = await client.assistantStageAttachment?.(conversationId, file);
        assert.ok(staged?.state === "staged", JSON.stringify(staged));
        const response = await respond('Replace the contents of the only spreadsheet with attachment "synthetic.csv".', 1, [
          readSheet, { tool: "change_spreadsheet", args: { change: { action: "replace-content", sheet, file: "[[A1.g1]]" } } },
        ], { attachments: [staged.attachment.id] });
        assert.equal(response.result.state, "answered", JSON.stringify(response.result));
        const edit = assistantAppliedEdits.list(at).find(row => row.turn.messageId === response.messageId);
        assert.ok(edit?.details.kind === "spreadsheets");
        assert.ok(priorWorkbook);
        assert.deepEqual(edit.details.attachment?.priorWorkbook, encodeEditableWorkbook(priorWorkbook));
        return { editId: edit.id, historyRevision: response.revision };
      };
      ({ editId, historyRevision } = await applyAttachment());
    }
    const applied = entry();
    const appliedWorkbook = workbooks.read(libraryId)?.workbook;
    assert.notDeepEqual(appliedWorkbook, priorWorkbook);
    if (scenario.kind === "attachment") assert.equal(appliedWorkbook?.sheets[0]?.rows[1]?.cells[0]?.value, "Attachment contents");
    const changed = "changed" in scenario && scenario.changed;
    const response = await respond("Undo the attachment save.", historyRevision, [
      { tool: "list_today_edits", args: {} }, { tool: "undo_edit", args: { edit: "[[U1.g1]]" } },
    ], { beforeLast: () => {
      if (changed) workbooks.save({ libraryId, version: applied.version + 1, createdAt: at, savedAt: at,
        workbook: { ...workbook, sheets: [{ ...workbook.sheets[0], rows: [{ id: "later", cells: [{ value: "Later contents" }] }] }] } }, applied.version);
    } });
    const after = entry(), records = assistantAppliedEdits.list(at);
    assert.ok(records.some(row => row.id === editId));
    const assertUndoOutcome = () => {
      if (changed || scenario.kind === "historical") {
        assert.ok(response.result.state === "no-reply", JSON.stringify(response.result));
        assert.equal(response.result.reason, changed ? "ASSISTANT_UNDO_STALE" : "ASSISTANT_UNDO_PRIOR_UNPROVED");
        assert.equal(ASSISTANT_FAILURES[response.result.reason], changed
          ? "Not undone: changed since." : "Not undone: the previous spreadsheet contents could not be verified.");
        assert.equal(after.version, changed ? applied.version + 1 : applied.version);
        if (changed) assert.equal(workbooks.read(libraryId)?.workbook.sheets[0]?.rows[0]?.cells[0]?.value, "Later contents");
        else assert.deepEqual(workbooks.read(libraryId)?.workbook, appliedWorkbook);
        assert.equal(records.length, 1);
      } else {
        assert.ok(response.result.state === "answered", JSON.stringify(response.result));
        const reversal = records.find(row => row.turn.messageId === response.messageId);
        assert.ok(reversal?.details.kind === "spreadsheets");
        assert.equal(records.length, 2);
        assert.equal(reversal.details.command, "save");
        assert.equal(after.version, applied.version + 1);
        assert.deepEqual(workbooks.read(libraryId)?.workbook, priorWorkbook);
      }
    };
    assertUndoOutcome();
    assertEditBudget(measured, scenario.kind === "attachment" ? 4 : 2, scenario);
  });
});
