import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it, vi } from "vitest";
import { AssistantToolRefusal } from "../../../src/backend/assistant/plugins/plugin.js";
import { EXECUTOR_EID } from "../../support/helpers/phase1f-executor-harness.js";
import { answered, call, message, world } from "./assistant-service-world.js";

type World = Awaited<ReturnType<typeof world>>;
const START = { workflow: "person-lookup", entries: [String(EXECUTOR_EID)] };
const PROPOSE = { workflow: "person-lookup", entries: ["10000001", "10000002"], dryRun: false };

function thinking() {
  const entered = Promise.withResolvers<void>();
  let closed = false;
  const step = (_body: unknown, signal: AbortSignal | null | undefined) => new ReadableStream<Uint8Array>({
    start(controller) {
      signal?.addEventListener("abort", () => {
        closed = true;
        controller.error(signal.reason);
      }, { once: true });
      entered.resolve();
    },
  });
  return { step, entered: entered.promise, closed: () => closed };
}

function chatOf(w: World) {
  const conversationId = w.create(), service = w.service();
  const now = () => w.account.clock.now().toISOString();
  const queue = () => w.storage.history.queueView(conversationId, now()) ?? assert.fail("queue missing");
  const rows = () => (w.storage.history.conversation(conversationId, now()) ?? assert.fail("chat missing")).messages;
  return {
    conversationId, queue, rows,
    add(text: string) {
      const request = w.request(conversationId, text);
      const result = w.service().changeTurn({ operation: "enqueue", request, expectedQueueRevision: queue().revision });
      return { id: request.messageId, result };
    },
    steer: (messageId: string) => w.service().changeTurn({ operation: "steer", conversationId, messageId }),
    stop: (messageId: string) => w.service().changeTurn({ operation: "stop", conversationId, messageId }),
    served: async () => (await w.service().conversation(conversationId))?.turnQueue,
    order: () => rows().map(row => [row.role, row.role === "operator" ? row.id : row.payload.parts.map(part => part.kind).join(), row.delivery]),
    idle: () => vi.waitFor(() => {
      assert.equal(queue().activeId, null);
      assert.deepEqual(queue().items, []);
    }),
    close: () => service.closeQueuedTurns(),
  };
}

const typed = (w: World, post: number) => (w.bodies[post] ?? assert.fail("missing model step")).input
  .flatMap(item => "role" in item && item.role === "user" && typeof item.content === "string" ? [item.content] : []);
const outputs = (w: World, post: number) => (w.bodies[post] ?? assert.fail("missing model step")).input
  .flatMap(item => "type" in item && item.type === "function_call_output" ? [item.output] : []);

it("takes every waiting message into the running answer after the current tool call, in order, and keeps its result", async () => {
  const w = await world(), chat = chatOf(w), ids: string[] = [];
  try {
    w.script.push(() => {
      ids.push(chat.add("Only this week").id, chat.add("And name the workflow").id);
      return call();
    }, message("Both answered"));
    const first = chat.add("What changed?").id;
    await chat.idle();
    assert.equal(w.counts().posts, 2);
    assert.equal(w.counts().tools, 1);
    assert.deepEqual(typed(w, 1), ["What changed?", "Only this week", "And name the workflow"]);
    assert.equal(outputs(w, 1).length, 1);
    assert.deepEqual(chat.order(), [["operator", first, "answered"], ["operator", ids[0], "answered"], ["operator", ids[1], "answered"], ["assistant", "text", "settled"]]);
  } finally {
    await chat.close();
    await w.close();
  }
});

it("takes in the messages before one that Relay answers itself and keeps that one and the later ones waiting in order", async () => {
  const w = await world();
  w.offerChecks({
    workbooks() { throw new AssistantToolRefusal("ASSISTANT_READ_UNAVAILABLE"); }, clock: w.account.clock,
    runs: { read: () => undefined, result: () => null, observe: () => () => {}, cancel: () => Promise.resolve(false) },
  });
  const chat = chatOf(w), held = thinking(), ids: string[] = [];
  try {
    w.script.push(() => {
      for (const text of ["Only this week", "Check the Tracker against UCPath", "Then list them"]) ids.push(chat.add(text).id);
      return call();
    }, held.step, message("Listed"));
    const first = chat.add("What changed?").id;
    await held.entered;
    assert.equal(chat.queue().activeId, ids[0]);
    assert.deepEqual(chat.queue().items.map(item => item.messageId), ids.slice(1));
    assert.deepEqual(typed(w, 1), ["What changed?", "Only this week"]);
    assert.deepEqual(chat.steer(ids[1] ?? ""), { state: "updated" });
    await chat.idle();
    assert.doesNotMatch(JSON.stringify(w.bodies), /Tracker/u);
    assert.deepEqual(chat.rows().filter(row => row.role === "operator").map(row => [row.id, row.delivery]),
      [[first, "answered"], [ids[0], "answered"], [ids[1], "refused"], [ids[2], "answered"]]);
  } finally {
    await chat.close();
    await w.close();
  }
});

it("starts the next answer with the message when the running answer ends first", async () => {
  const w = await world(), chat = chatOf(w);
  try {
    w.script.push(() => {
      chat.add("And then?");
      return message("First answer");
    }, message("Second answer"));
    chat.add("What changed?");
    await chat.idle();
    assert.deepEqual(chat.order().map(([role]) => role), ["operator", "assistant", "operator", "assistant"]);
  } finally {
    await chat.close();
    await w.close();
  }
});

it("closes the model step at once on Steer and goes on with the message", async () => {
  const w = await world(), chat = chatOf(w), held = thinking();
  try {
    w.script.push(call(), held.step, message("Answer to both"));
    const first = chat.add("What changed?").id;
    await held.entered;
    const next = chat.add("Only this week").id;
    assert.equal(held.closed(), false);
    assert.deepEqual(chat.steer(next), { state: "updated" });
    await chat.idle();
    assert.equal(held.closed(), true);
    assert.equal(w.counts().tools, 1);
    assert.deepEqual(typed(w, 2), ["What changed?", "Only this week"]);
    assert.equal(outputs(w, 2).length, 1);
    assert.deepEqual(chat.order(), [["operator", first, "answered"], ["operator", next, "answered"], ["assistant", "text", "settled"]]);
    assert.deepEqual(chat.steer(next), { state: "updated" });
    assert.deepEqual(chat.steer(randomUUID()), { state: "refused", code: "ASSISTANT_CONVERSATION_STALE" });
  } finally {
    await chat.close();
    await w.close();
  }
});

it("lets a run start finish on Steer, says so, keeps its chip above the message and starts nothing again", async () => {
  const w = await world(), chat = chatOf(w), entered = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  let starts = 0, aborted = false;
  try {
    w.offerSessions({ async start(_turn, _request, { signal }) {
      starts++;
      entered.resolve();
      await started.promise;
      aborted = signal.aborted;
      return [w.run()];
    } });
    w.script.push(call("start_session", { ...START, workflow: "Person Lookup" }), call("start_session", START), message("Still running"));
    const first = chat.add("Start Person Lookup").id;
    await entered.promise;
    const next = chat.add("Tell me when it is done").id;
    chat.steer(next);
    assert.equal((await chat.served())?.steerId, next);
    assert.equal(chat.queue().items.length, 1);
    started.resolve();
    await chat.idle();
    assert.equal(aborted, false);
    assert.equal(starts, 1);
    assert.equal((await chat.served())?.steerId, undefined);
    assert.deepEqual(chat.order(), [["operator", first, "answered"], ["assistant", "session", "settled"], ["operator", next, "answered"], ["assistant", "text", "settled"]]);
  } finally {
    started.resolve();
    await chat.close();
    await w.close();
  }
});

it("withdraws a proposal nobody has seen when a message is taken in", async () => {
  const w = await world(), chat = chatOf(w);
  try {
    w.script.push(() => {
      chat.add("Leave out the second one");
      return call("propose_workflow_start", PROPOSE);
    }, message("Which date?"), message("Nothing to start"));
    chat.add("Look these up");
    await chat.idle();
    assert.match(outputs(w, 1)[0] ?? "", /withdrawn/u);
    assert.equal(w.typed().owner.open(chat.conversationId), undefined);
    chat.add("yes");
    await chat.idle();
    assert.equal(w.typed().submitted.length, 0);
  } finally {
    await chat.close();
    await w.close();
  }
});

it("refuses a yes sent during an answer and closes a shown proposal when another instruction comes first", async () => {
  const w = await world(), chat = chatOf(w), held = thinking();
  try {
    w.script.push(call("propose_workflow_start", PROPOSE), message("Review these"), held.step, message("Changed"), message("Nothing to start"));
    chat.add("Look these up");
    await chat.idle();
    assert.ok(w.typed().owner.open(chat.conversationId));
    chat.add("Leave out the second one");
    await held.entered;
    assert.equal(w.typed().owner.open(chat.conversationId), undefined);
    assert.deepEqual(chat.add("yes").result, { state: "refused", code: "ASSISTANT_CONVERSATION_BUSY" });
    chat.steer(chat.add("Never mind").id);
    await chat.idle();
    chat.add("yes");
    await chat.idle();
    assert.equal(w.typed().submitted.length, 0);
  } finally {
    await chat.close();
    await w.close();
  }
});

it.each([false, true])("applies a stored yes once when a message arrives before its action starts (Send now: %s)", async now => {
  const w = await world(), chat = chatOf(w);
  try {
    w.script.push(call("propose_workflow_start", PROPOSE), message("Review these"), message("Next answer"));
    chat.add("Look these up");
    await chat.idle();
    const revision = chat.queue().revision, yes = w.request(chat.conversationId, "yes");
    let next = "";
    w.onAnswer(() => {
      next = chat.add("What else is waiting?").id;
      if (now) assert.deepEqual(chat.steer(next), { state: "updated" });
    });
    assert.deepEqual(w.service().changeTurn({ operation: "enqueue", request: yes, expectedQueueRevision: revision }), { state: "updated" });
    await chat.idle();
    assert.equal(w.typed().submitted.length, 2);
    const order = chat.rows().filter(row => row.role === "operator").map(row => [row.id, row.delivery]);
    assert.deepEqual(order.slice(-2), [[yes.messageId, "answered"], [next, "answered"]]);
  } finally {
    await chat.close();
    await w.close();
  }
});

it("lets Stop win over a waiting message and over a message already taken in", async () => {
  const w = await world(), chat = chatOf(w), held = thinking(), again = thinking();
  try {
    w.script.push(held.step, again.step);
    const first = chat.add("What changed?").id;
    await held.entered;
    const next = chat.add("Only this week").id;
    chat.steer(next);
    await again.entered;
    assert.deepEqual(chat.stop(first), { state: "updated" });
    await chat.idle();
    assert.equal(again.closed(), true);
    assert.deepEqual(chat.order(), [["operator", first, "answered"], ["operator", next, "refused"]]);
  } finally {
    await chat.close();
    await w.close();
  }
});

it("prefers Stop when it is pressed together with Steer", async () => {
  const w = await world(), chat = chatOf(w), held = thinking();
  try {
    w.script.push(held.step, message("Next answer"));
    const first = chat.add("What changed?").id;
    await held.entered;
    const next = chat.add("Only this week").id;
    assert.deepEqual(chat.steer(next), { state: "updated" });
    chat.stop(first);
    await chat.idle();
    assert.deepEqual(chat.order().slice(0, 2), [["operator", first, "refused"], ["operator", next, "answered"]]);
    assert.deepEqual(typed(w, 1), ["Only this week"]);
  } finally {
    await chat.close();
    await w.close();
  }
});

it("keeps the message waiting once when Relay closes during the answer and answers it once after the restart", async () => {
  const w = await world(), chat = chatOf(w), held = thinking();
  try {
    w.script.push(held.step, message("After the restart"));
    chat.add("What changed?");
    await held.entered;
    const next = chat.add("Only this week").id;
    await chat.close();
    assert.deepEqual(chat.queue().items.map(item => item.messageId), [next]);
    w.restart();
    w.service().resumeQueuedTurns();
    await chat.idle();
    assert.equal(chat.rows().filter(row => row.id === next).length, 1);
    assert.equal(w.counts().posts, 2);
  } finally {
    await w.service().closeQueuedTurns();
    await w.close();
  }
});

it("never resumes or repeats a message that was taken in before the restart", async () => {
  const w = await world(), chat = chatOf(w), held = thinking(), again = thinking();
  try {
    w.script.push(held.step, again.step);
    chat.add("What changed?");
    await held.entered;
    const next = chat.add("Only this week").id;
    chat.steer(next);
    await again.entered;
    await chat.close();
    w.restart();
    w.service().resumeQueuedTurns();
    await chat.idle();
    assert.equal(chat.rows().filter(row => row.id === next).length, 1);
    assert.equal(w.counts().posts, 2);
  } finally {
    await w.service().closeQueuedTurns();
    await w.close();
  }
});

it("answers a direct send that took in a message with its stored receipt", async () => {
  const w = await world(), chat = chatOf(w);
  try {
    w.script.push(() => {
      chat.add("Only this week");
      return call();
    }, message("Both answered"), message("Alone"));
    const envelope = await w.send(w.request(chat.conversationId, "What changed?"));
    assert.ok(envelope.kind === "delivery" && envelope.receipt.delivery === "answered");
    await chat.idle();
    answered(await w.send(w.request(chat.conversationId, "Anything else?")));
  } finally {
    await chat.close();
    await w.close();
  }
});
