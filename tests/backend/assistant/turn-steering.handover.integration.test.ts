import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "vitest";
import { z } from "zod";
import { AssistantChangeOutput, AssistantToolRefusal } from "../../../src/backend/assistant/plugins/plugin.js";
import { AssistantAcceptedTurnSchema } from "../../../src/models/dashboard/assistant.js";
import { WorkbookLibraryEntrySchema } from "../../../src/models/dashboard/workbook-library.js";
import { completedResponseStream, partialTextStream } from "../../support/helpers/chatgpt-response-stream.js";
import { sessionAuthorizationFixture } from "../../support/helpers/assistant-session-claims.js";
import { EXECUTOR_EID } from "../../support/helpers/phase1f-executor-harness.js";
import { chatOf, outputs, thinking, typed, type World } from "./assistant-chat-world.js";
import { call, message, world, type AssistantM1Sessions } from "./assistant-service-world.js";

const START = { workflow: "person-lookup", entries: [String(EXECUTOR_EID)] };
const sent = (w: World, post: number) => JSON.stringify(w.bodies[post] ?? assert.fail("missing model step"));

function countStarts(w: World, start: AssistantM1Sessions["start"] = () => Promise.resolve([w.run()])) {
  const modes: string[] = [];
  w.offerSessions({ start(turn, request, options) {
    modes.push(options.approvalMode);
    return start(turn, request, options);
  } });
  return modes;
}

function offerExactEdit(w: World, text: string) {
  const applied: string[] = [];
  w.offerEdit({ kind: "change", tier: "write-local", name: "change_fixture", description: "Change the test value.",
    parameters: z.strictObject({ value: z.literal("after") }), output: AssistantChangeOutput, privacy: [],
    change(_value, context) {
      if (context.operatorText !== text) throw new AssistantToolRefusal("ASSISTANT_VALUE_NEEDS_SOURCE");
      return Promise.resolve(() => {
        applied.push(context.operatorText);
        return { kind: "text", runs: [{ kind: "value", previous: "before", value: "after" }] };
      });
    },
  });
  return applied;
}

const trackerEntry = () => WorkbookLibraryEntrySchema.parse({ libraryId: "synthetic-tracker", version: 1, name: "Tracker", updatedAt: "2026-11-08T12:00:00Z",
  rowCount: 1, metadata: { typeId: "tracker", sharePoint: null },
  type: { id: "tracker", name: "Tracker", keyFieldId: "eid", fields: ["eid"], defaultWorkbookId: "synthetic-tracker" }, worksheets: [{ id: "tracker", name: "Tracker" }],
  state: { libraryId: "synthetic-tracker", revision: 1, removed: false, pinned: false, tags: [], origin: { kind: "local" } } });

it.each(["Stop", "a provider failure", "a restart"])("never sends a request that ended by %s again after it took in a message", async end => {
  const w = await world(), chat = chatOf(w), held = thinking(), again = thinking();
  try {
    w.script.push(held.step, end === "a provider failure" ? partialTextStream("cut off") : again.step, message("Listed"));
    const first = chat.add("Start Person Lookup for the first person").id;
    await held.entered;
    const next = chat.add("Then for the second person").id;
    chat.steer(next);
    if (end !== "a provider failure") await again.entered;
    if (end === "Stop") chat.stop(first);
    if (end === "a restart") {
      await chat.close();
      w.restart();
    }
    await chat.idle();
    chat.add("Which runs failed today?");
    await chat.idle();
    assert.deepEqual(typed(w, 2), ["Which runs failed today?"]);
  } finally {
    await w.service().closeQueuedTurns();
    await w.close();
  }
});

it("keeps a started run in later context but not the request that was stopped after it", async () => {
  const w = await world(), chat = chatOf(w), held = thinking();
  try {
    countStarts(w);
    w.script.push(() => {
      chat.add("Then for the second person");
      return call("start_session", START);
    }, held.step, message("Listed"));
    const first = chat.add("Start Person Lookup for both").id;
    await held.entered;
    chat.stop(first);
    await chat.idle();
    chat.add("Which runs failed today?");
    await chat.idle();
    assert.deepEqual(typed(w, 2), ["Which runs failed today?"]);
    assert.match(sent(w, 2), /Started 1 read-only session\(s\)\. That answer then ended early/u);
  } finally {
    await chat.close();
    await w.close();
  }
});

it("sends every message of a finished answer again as context", async () => {
  const w = await world(), chat = chatOf(w);
  try {
    w.script.push(() => {
      chat.add("Only this week");
      return call();
    }, message("Both answered"), message("Last one"));
    chat.add("What changed?");
    await chat.idle();
    assert.equal(w.counts().posts, 2);
    chat.add("And today?");
    await chat.idle();
    assert.deepEqual(typed(w, 2), ["What changed?", "Only this week", "And today?"]);
  } finally {
    await chat.close();
    await w.close();
  }
});

it.each([
  { first: "ask", next: "full-access", used: "ask" },
  { first: "full-access", next: "ask", used: "ask" },
  { first: "full-access", next: "full-access", used: "full-access" },
] as const)("starts with $used access when a $first message takes in a $next message", async ({ first, next, used }) => {
  const w = await world(), chat = chatOf(w);
  try {
    const modes = countStarts(w);
    w.script.push(() => {
      chat.add("Only the first person", { approvalMode: next });
      return call();
    }, call("start_session", START), message("Started"));
    chat.add("Start Person Lookup", { approvalMode: first });
    await chat.idle();
    assert.equal(w.counts().posts, 3);
    assert.deepEqual(modes, [used]);
  } finally {
    await chat.close();
    await w.close();
  }
});

it("keeps the strictest access for a third message", async () => {
  const w = await world(), chat = chatOf(w);
  try {
    const modes = countStarts(w);
    const adding = (text: string) => () => {
      chat.add(text, { approvalMode: "full-access" });
      return call();
    };
    w.script.push(adding("Only the first person"), adding("And name the workflow"), call("start_session", START), message("Started"));
    chat.add("Start Person Lookup");
    await chat.idle();
    assert.equal(w.counts().posts, 4);
    assert.deepEqual(modes, ["ask"]);
  } finally {
    await chat.close();
    await w.close();
  }
});

it.each(["Set the timeout to 30", "Undo the last change", "Watch this run"])("finishes \"%s\" before a waiting message goes in", async text => {
  const w = await world(), chat = chatOf(w);
  try {
    const applied = offerExactEdit(w, text);
    w.script.push(() => {
      chat.add("What else is waiting?");
      return call();
    }, call("change_fixture", { value: "after" }), message("Nothing else"));
    chat.add(text);
    await chat.idle();
    assert.deepEqual(applied, [text]);
    assert.deepEqual(chat.order().map(([role, , delivery]) => [role, delivery]),
      [["operator", "answered"], ["assistant", "settled"], ["operator", "answered"], ["assistant", "settled"]]);
  } finally {
    await chat.close();
    await w.close();
  }
});

it("ends an edit request as stopped on Steer and never applies it", async () => {
  const w = await world(), chat = chatOf(w), held = thinking();
  try {
    const applied = offerExactEdit(w, "Set the timeout to 30");
    w.script.push(call(), held.step, message("Nothing else"));
    const first = chat.add("Set the timeout to 30").id;
    await held.entered;
    const next = chat.add("Never mind").id;
    assert.deepEqual(chat.steer(next), { state: "updated" });
    await chat.idle();
    assert.deepEqual(applied, []);
    assert.deepEqual(typed(w, 2), ["Never mind"]);
    assert.deepEqual(chat.rows().filter(row => row.role === "operator").map(row => [row.id, row.delivery, row.code]),
      [[first, "refused", "ASSISTANT_CANCELLED"], [next, "answered", null]]);
  } finally {
    await chat.close();
    await w.close();
  }
});

it("answers the running question before an edit request that waits", async () => {
  const w = await world(), chat = chatOf(w);
  try {
    const applied = offerExactEdit(w, "Set the timeout to 30");
    w.script.push(() => {
      chat.add("Set the timeout to 30");
      return call();
    }, message("Nothing changed"), call("change_fixture", { value: "after" }));
    chat.add("What changed?");
    await chat.idle();
    assert.equal(applied.length, 1);
    assert.deepEqual(chat.order().map(([role]) => role), ["operator", "assistant", "operator", "assistant"]);
  } finally {
    await chat.close();
    await w.close();
  }
});

it.each([false, true])("leaves a message that does not fit waiting and answers the first one (Steer: %s)", async steer => {
  const w = await world(), chat = chatOf(w), held = thinking();
  try {
    const files = [await chat.textFile(30_000), await chat.textFile(30_000)];
    w.script.push(call(), steer ? held.step : () => {
      chat.add("Compare it with this one", { attachments: files.slice(1) });
      return call("read_fixture", { query: "lookup" });
    }, message("First answer"));
    const first = chat.add("What does this say?", { attachments: files.slice(0, 1) }).id;
    if (steer) {
      await held.entered;
      chat.steer(chat.add("Compare it with this one", { attachments: files.slice(1) }).id);
    }
    await chat.idle();
    assert.deepEqual(chat.order().slice(0, 2), [["operator", first, "answered"], ["assistant", "text", "settled"]]);
    assert.equal(w.counts().posts, 3);
  } finally {
    await chat.close();
    await w.close();
  }
});

it("ends the running answer on Steer to a separations check and starts the check with nothing carried", async () => {
  const w = await world();
  w.offerSessions({ start: () => Promise.resolve([w.run()]) });
  w.offerChecks({
    workbooks: () => ({ catalog: () => [trackerEntry()], create: () => assert.fail("no create"), createReferenceCapture: () => assert.fail("no capture"),
      read: () => assert.fail("no read") }),
    clock: w.account.clock, runs: { read: () => undefined, result: () => null, observe: () => () => {}, cancel: () => Promise.resolve(false) },
  });
  const chat = chatOf(w), held = thinking();
  try {
    w.script.push(call(), held.step, message("Not a check"));
    const first = chat.add("What changed?").id;
    await held.entered;
    chat.steer(chat.add("Check the Tracker against UCPath").id);
    await chat.idle();
    const body = w.bodies[2] ?? assert.fail("the check made no request");
    assert.deepEqual(body.tools.flatMap(namespace => namespace.tools.map(tool => tool.name)), ["start_session"]);
    assert.equal(body.input.some(item => "type" in item && item.type === "function_call"), false);
    assert.deepEqual(chat.rows().filter(row => row.id === first).map(row => [row.delivery, row.code]), [["refused", "ASSISTANT_CANCELLED"]]);
  } finally {
    await w.service().closeQueuedTurns();
    await w.close();
  }
});

it("ends refused when a start failed before the message went in and the model only says it worked", async () => {
  const w = await world(), chat = chatOf(w);
  try {
    countStarts(w, () => Promise.reject(new AssistantToolRefusal("ASSISTANT_PROPOSAL_REFUSED")));
    let next = "";
    w.script.push(() => {
      next = chat.add("Tell me when it is done").id;
      return call("start_session", START);
    }, message("I started it"));
    chat.add("Start Person Lookup");
    await chat.idle();
    assert.equal(w.counts().posts, 2);
    assert.deepEqual(chat.rows().filter(row => row.id === next).map(row => [row.delivery, row.code]), [["refused", "ASSISTANT_PROPOSAL_REFUSED"]]);
    assert.doesNotMatch(JSON.stringify(chat.rows()), /I started it/u);
  } finally {
    await chat.close();
    await w.close();
  }
});

it("asks the model again when the steered message is removed before it goes in", async () => {
  const w = await world(), chat = chatOf(w), held = thinking();
  try {
    w.script.push(held.step, message("Answered alone"));
    const first = chat.add("What changed?").id;
    await held.entered;
    const next = chat.add("Only this week").id;
    chat.steer(next);
    assert.deepEqual(chat.remove(next), { state: "updated" });
    await chat.idle();
    assert.deepEqual(typed(w, 1), ["What changed?"]);
    assert.deepEqual(chat.order(), [["operator", first, "answered"], ["assistant", "text", "settled"]]);
  } finally {
    await chat.close();
    await w.close();
  }
});

it("asks storage again which files of an earlier message the model may still see", async () => {
  const w = await world(), chat = chatOf(w);
  try {
    const file = await chat.textFile(40);
    let first = "";
    w.script.push(() => {
      chat.add("Use the new file instead");
      w.leaveFilesOut(first);
      return call();
    }, message("Send the new file"));
    first = chat.add("What does this say?", { attachments: [file] }).id;
    await chat.idle();
    assert.match(sent(w, 0), /a{40}/u);
    assert.doesNotMatch(sent(w, 1), /a{40}/u);
    assert.deepEqual(typed(w, 1), ["What does this say?", "Use the new file instead"]);
  } finally {
    await chat.close();
    await w.close();
  }
});

it("remembers a started run that got no reference because the chat is full of them", async () => {
  const w = await world(), chat = chatOf(w);
  try {
    const modes = countStarts(w);
    const people = Array.from({ length: 500 }, (_, index) => String(20_000_000 + index));
    w.script.push(message("Noted"), () => {
      chat.add("Only the first person");
      return call("start_session", START);
    }, call("start_session", START), message("Started"));
    chat.add(`Keep these ${people.slice(0, 250).join(" ")}`);
    await chat.idle();
    chat.add(`Start Person Lookup ${people.slice(250).join(" ")}`);
    await chat.idle();
    assert.equal(w.counts().posts, 4);
    assert.equal(modes.length, 1);
  } finally {
    await chat.close();
    await w.close();
  }
});

it("tells the model that a repeated start call started nothing new", async () => {
  const w = await world(), chat = chatOf(w);
  try {
    const modes = countStarts(w);
    w.script.push(() => {
      chat.add("Start it again");
      return call("start_session", START);
    }, call("start_session", START), message("It was already started"));
    chat.add("Start Person Lookup");
    await chat.idle();
    assert.equal(modes.length, 1);
    assert.match(outputs(w, 2).at(-1) ?? "", /already-started/u);
  } finally {
    await chat.close();
    await w.close();
  }
});

it.each([false, true])("keeps earlier reasoning only while the account stays the same (switched: %s)", async switched => {
  const w = await world(), chat = chatOf(w);
  try {
    const reasoning = { type: "reasoning", id: "rs_synthetic", summary: [], encrypted_content: "synthetic-opaque-reasoning" };
    w.script.push(() => {
      chat.add("Only this week");
      if (switched) w.switchAccount();
      return completedResponseStream([reasoning, { type: "function_call", namespace: "relay", name: "read_fixture", call_id: randomUUID(),
        arguments: JSON.stringify({ query: "lookup" }), status: "completed" }], "gpt-6.1-sol", randomUUID(), { input_tokens: 4, output_tokens: 2, total_tokens: 6 });
    }, message("Both answered"));
    chat.add("What changed?");
    await chat.idle();
    assert.equal(w.counts().posts, 2);
    assert.equal(outputs(w, 1).length, 1);
    assert.equal(sent(w, 1).includes("synthetic-opaque-reasoning"), !switched);
  } finally {
    await chat.close();
    await w.close();
  }
});

it.each([false, true])("starts a run once when three joined messages ask for the same start (chat full of references: %s)", async full => {
  const w = await world(), chat = chatOf(w);
  try {
    const modes = countStarts(w), people = Array.from({ length: full ? 500 : 0 }, (_, index) => String(20_000_000 + index));
    w.script.push(message("Noted"), () => {
      chat.add("Start it again");
      return call("start_session", START);
    }, () => {
      chat.add("And once more");
      return call("start_session", START);
    }, call("start_session", START), message("It was already started"));
    chat.add(`Keep these ${people.slice(0, 250).join(" ")}`);
    await chat.idle();
    chat.add(`Start Person Lookup ${people.slice(250).join(" ")}`);
    await chat.idle();
    assert.equal(w.counts().posts, 5);
    assert.equal(modes.length, 1);
    assert.equal(outputs(w, 4).filter(output => output.includes("already-started")).length, 2);
  } finally {
    await chat.close();
    await w.close();
  }
});

it("keeps the workflow the operator named when a joined message names none", async () => {
  const w = await world(), chat = chatOf(w);
  try {
    const modes = countStarts(w);
    w.script.push(() => {
      chat.add("Only the first person");
      return call("read_fixture", { query: "lookup" });
    }, call("start_session", { workflow: "separations", entries: ["4502"] }), message("Which one?"));
    chat.add("Start Person Lookup");
    await chat.idle();
    assert.deepEqual(modes, []);
    assert.match(outputs(w, 2).at(-1) ?? "", /The operator requested/u);
  } finally {
    await chat.close();
    await w.close();
  }
});

const selectedRun = () => ({ subjectRef: `run_${randomUUID()}_1` });
it.each([
  ["another workflow", { text: "Start Person Lookup" }, { text: "Start Separations" }],
  ["another selected run", { text: "Why did this fail?", ...selectedRun() }, { text: "And this one?", ...selectedRun() }],
  ["a run when none was selected", { text: "What changed?" }, { text: "Why did this fail?", ...selectedRun() }],
])("answers a waiting message on its own when it names %s", async (_case, first, second) => {
  const w = await world(), chat = chatOf(w);
  const add = ({ text, ...extra }: { text: string; subjectRef?: string }) => chat.add(text, extra).id;
  try {
    const ids: string[] = [];
    w.script.push(() => {
      ids.push(add(second));
      return call("read_fixture", { query: "lookup" });
    }, message("First answer"), message("Second answer"));
    ids.unshift(add(first));
    await chat.idle();
    assert.deepEqual(typed(w, 1), [first.text]);
    assert.deepEqual(chat.order(), ids.flatMap(id => [["operator", id, "answered"], ["assistant", "text", "settled"]]));
  } finally {
    await chat.close();
    await w.close();
  }
});

it("keeps the selected run when a joined message selects none", async () => {
  const w = await world(), chat = chatOf(w);
  try {
    w.script.push(() => {
      chat.add("Only the last step");
      return call("read_fixture", { query: "lookup" });
    }, message("Both answered"));
    chat.add("Why did this fail?", selectedRun());
    await chat.idle();
    assert.deepEqual(typed(w, 1), ["Why did this fail?", "Only the last step"]);
    assert.match(sent(w, 1), /The operator has selected the run/u);
  } finally {
    await chat.close();
    await w.close();
  }
});

it("refuses a call ID of the earlier message before anything runs", async () => {
  const w = await world(), chat = chatOf(w), callId = `call_${randomUUID()}`;
  const repeated = (name: string, args: unknown) => completedResponseStream([{ type: "function_call", namespace: "relay", name, call_id: callId,
    arguments: JSON.stringify(args), status: "completed" }], "gpt-6.1-sol", randomUUID(), { input_tokens: 4, output_tokens: 2, total_tokens: 6 });
  try {
    const modes = countStarts(w);
    w.script.push(() => {
      chat.add("Only the first person");
      return repeated("read_fixture", { query: "lookup" });
    }, repeated("start_session", START), message("Unexpected start"));
    chat.add("Start Person Lookup");
    await chat.idle();
    assert.equal(w.counts().posts, 2);
    assert.ok(w.bodies[1]?.input.some(item => "type" in item && item.type === "function_call" && item.call_id === callId));
    assert.equal(chat.rows().at(-1)?.code, "ASSISTANT_INVALID");
    assert.deepEqual(modes, []);
  } finally {
    await chat.close();
    await w.close();
  }
});

it("counts every request a repeated Steer closes toward the eight of one message", async () => {
  const w = await world(), chat = chatOf(w), held = Array.from({ length: 8 }, thinking);
  try {
    const files = [await chat.textFile(30_000), await chat.textFile(30_000)];
    w.script.push(...held.map(({ step }) => step), message("Later"), message("Later"));
    const first = chat.add("What does this say?", { attachments: files.slice(0, 1) }).id;
    await held[0]?.entered;
    const next = chat.add("Compare it with this one", { attachments: files.slice(1) }).id;
    for (const { entered } of held) {
      await entered;
      chat.steer(next);
    }
    await chat.idle();
    const row = chat.rows().find(({ id }) => id === first);
    assert.deepEqual([row?.delivery, row?.code], ["refused", "ASSISTANT_LIMIT"]);
  } finally {
    await chat.close();
    await w.close();
  }
});

it("never sends a joined message again that was stopped after its own start, and still names the run", async () => {
  const w = await world(), chat = chatOf(w), held = thinking();
  try {
    const modes = countStarts(w), ids: string[] = [];
    w.script.push(() => {
      ids.push(chat.add("Then look up both people").id);
      return call("read_fixture", { query: "lookup" });
    }, call("start_session", START), held.step, message("Listed"));
    chat.add("Start Person Lookup");
    await held.entered;
    chat.stop(ids[0] ?? assert.fail("missing message"));
    await chat.idle();
    chat.add("Which runs failed today?");
    await chat.idle();
    assert.equal(modes.length, 1);
    assert.deepEqual(typed(w, 3), ["Which runs failed today?"]);
    assert.match(sent(w, 3), /Started 1 read-only session/u);
  } finally {
    await chat.close();
    await w.close();
  }
});

it("asks before a start when Full access was turned off and on again during the answer", async () => {
  const w = await world(), chat = chatOf(w), modes: string[] = [], owner = sessionAuthorizationFixture({ fullAccess: true });
  w.offerSessions({ start: owner.authorization.start, forTurn: approvalMode => ({ ...owner.authorization.forTurn(approvalMode), start(_turn, _request, options) {
    modes.push(options.approvalMode);
    return Promise.resolve([w.run()]);
  } }) });
  try {
    w.script.push(() => {
      chat.add("Only the first person", { approvalMode: "full-access" });
      owner.setFullAccess(false);
      owner.setFullAccess(true);
      return call("read_fixture", { query: "lookup" });
    }, call("start_session", START), message("Started"));
    chat.add("Start Person Lookup", { approvalMode: "full-access" });
    await chat.idle();
    assert.deepEqual(modes, ["ask"]);
  } finally {
    await chat.close();
    await w.close();
  }
});

async function repeatedLookup(reference: string) {
  const w = await world(), chat = chatOf(w);
  try {
    const modes = countStarts(w);
    w.script.push(call("read_fixture", { query: "lookup" }), () => {
      chat.add("Only the first person");
      return call("start_session", { ...START, entries: ["[[E1.g1]]"] });
    }, call("start_session", { ...START, entries: [reference] }), message("It was already started"));
    chat.add(`Start Person Lookup for ${EXECUTOR_EID}`);
    await chat.idle();
    assert.equal(modes.length, 1);
    assert.match(outputs(w, 3).at(-1) ?? "", /already-started/u);
  } finally {
    await chat.close();
    await w.close();
  }
}

it("recognizes a person reference for the same Employee ID after a message joins", () => repeatedLookup("[[P1.g1]]"));

it("recognizes a padded reference for the same submission after a message joins", () => repeatedLookup("[[P1.g1]] "));

it.each(["Alex Reed;Sam Lee", "   "])("answers an invalid lookup entry %j and accepts a corrected call", async entry => {
  const w = await world(), chat = chatOf(w), s = sessionAuthorizationFixture();
  try {
    const calls = countStarts(w, (accepted, request) => {
      const turn = AssistantAcceptedTurnSchema.parse({ ...accepted, ...s.owner });
      return s.start(turn, request.workflowId, request.entries);
    });
    w.script.push(call("start_session", { ...START, entries: [entry] }), () => {
      assert.equal(s.submitted.length, 0);
      return call("start_session", START);
    }, message("Started"));
    chat.add(`Start Person Lookup for ${EXECUTOR_EID}`);
    await chat.idle();
    assert.deepEqual(outputs(w, 1), ['{"error":"ASSISTANT_PROPOSAL_REFUSED","text":"The plan refused this proposal. Review it in Run."}']);
    assert.equal(w.bodies.length, 3);
    assert.deepEqual(calls, ["ask", "ask"]);
    assert.equal(s.plans.length, 1);
    assert.equal(s.submitted.length, 1);
  } finally {
    await chat.close();
    await w.close();
  }
});
