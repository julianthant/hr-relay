import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it, vi } from "vitest";
import { z } from "zod";
import { AssistantToolRefusal } from "../../../src/backend/assistant/plugins/plugin.js";
import { partialTextStream } from "../../support/helpers/chatgpt-response-stream.js";
import { EXECUTOR_EID } from "../../support/helpers/phase1f-executor-harness.js";
import { sessionAuthorizationFixture } from "../../support/helpers/assistant-session-claims.js";
import { answered, call, message, result, world, type AssistantM1Sessions } from "./assistant-service-world.js";

it("starts a session under the accepted turn in ask mode and appends its server-authored session part", async () => {
  const w = await world();
  try {
    const input = w.request(undefined, "Start Person Lookup"), starts: Parameters<AssistantM1Sessions["start"]>[] = [];
    w.offerSessions({
      async start(...args) {
        starts.push(args);
        return [w.run()];
      }
    });
    w.script.push(
      call("start_session", { workflow: "person-lookup", entries: [String(EXECUTOR_EID)] }),
      call("start_session", { workflow: "Person Lookup", entries: [String(EXECUTOR_EID)] }),
      message("Started")
    );
    const answer = result(await w.send(input));
    assert.equal(answer.state, "answered");
    if (answer.state !== "answered") assert.fail();
    assert.equal(starts.length, 1);
    const [accepted, request, { approvalMode: mode }] = starts[0] ?? assert.fail();
    assert.equal(accepted.messageId, input.messageId);
    assert.deepEqual(request, { workflowId: "person-lookup", entries: [String(EXECUTOR_EID)] });
    assert.equal(mode, "ask");
    const session = answer.reply.parts.at(-1);
    assert.ok(session?.kind === "session");
    assert.equal(session.runId, w.run().envelope.runId);
    assert.equal(session.meta, "queued");
    assert.equal(JSON.stringify(w.bodies).includes(w.run().envelope.runId), false);
  } finally {
    await w.close();
  }
});
it("keeps a started session's chip when the final inference then fails, and settles it as a reply that cannot be resent", async () => {
  const w = await world(); try {
    let starts = 0;
    w.offerSessions({ start() { starts++; return Promise.resolve([w.run()]); } });
    w.script.push(call("start_session", { workflow: "person-lookup", entries: [String(EXECUTOR_EID)] }), partialTextStream("incomplete"));
    const input = w.request(undefined, "Start Person Lookup"), envelope = await w.send(input); const reply = result(envelope);
    assert.equal(reply.state, "answered"); if (reply.state !== "answered") assert.fail();
    assert.equal(envelope.receipt?.delivery, "answered");
    const [failed, session] = reply.reply.parts;
    assert.ok(failed?.kind === "text" && failed.runs[0]?.kind === "failure" && failed.runs[0].code === "ASSISTANT_RESPONSE_INCOMPLETE");
    assert.ok(session?.kind === "session"); assert.equal(session.runId, w.run().envelope.runId);
    assert.equal(starts, 1);
    const stored = await w.service().conversation(input.conversationId); assert.ok(stored);
    assert.ok(stored.messages.at(-1)?.payload.parts.some(part => part.kind === "session"));
  } finally { await w.close(); }
});
it("offers no retry after a session start was attempted and refuses session tools without their owner before the provider", async () => {
  const w = await world(); try {
    w.offerSessions({ start() { return Promise.reject(new AssistantToolRefusal("ASSISTANT_READ_UNAVAILABLE")); } });
    w.script.push(call("start_session", { workflow: "person-lookup", entries: [String(EXECUTOR_EID)] }), message("No"));
    const refusal = result(await w.send(w.request(undefined, "Start Person Lookup"))); assert.equal(refusal.state, "no-reply"); if (refusal.state !== "no-reply") assert.fail();
    assert.equal(refusal.reason, "ASSISTANT_READ_UNAVAILABLE"); assert.equal(refusal.canRetry, false);
    w.offerSessions(); const posts = w.counts().posts;
    const unowned = result(await w.send()); assert.equal(unowned.state, "no-reply"); if (unowned.state !== "no-reply") assert.fail();
    assert.equal(unowned.reason, "ASSISTANT_UNAVAILABLE"); assert.equal(w.counts().posts, posts);
  } finally { await w.close(); }
});

for (const [mode, allowed] of [["full-access", true], ["ask", true], ["full-access", false]] as const)
  it(`passes the composer's ${mode} pick to the real session owner (Full access ${allowed ? "on" : "off"})`, async () => {
    const w = await world(); try {
      const owner = sessionAuthorizationFixture({ fullAccess: allowed, at: w.account.clock.now().toISOString(), current: () => ({ profileId: w.storage.profileId(), epoch: w.storage.epoch() }) });
      w.offerSessions(owner.authorization);
      w.script.push(call("start_session", { workflow: "separations", entries: ["4502"] }), message("Done"));
      const envelope = await w.service().respond({ ...w.request(undefined, "Start a Separations dry run for 4502"), approvalMode: mode }, new AbortController().signal);
      if (mode === "full-access" && allowed) {
        const answer = result(envelope); assert.equal(answer.state, "answered"); if (answer.state !== "answered") assert.fail();
        assert.equal(owner.submitted.length, 1); assert.equal(owner.plans[0]?.dryRun, true); assert.equal(owner.claims.all()[0]?.claim.approvalMode, "full-access");
        assert.equal(answer.reply.parts.at(-1)?.kind, "session");
      } else assert.equal(owner.plans.length + owner.claims.all().length + owner.submitted.length, 0);
    } finally { await w.close(); }
  });

it("starts Separations dry runs from a singular request and a follow-up in the same chat", async () => {
  const w = await world(); try {
    const owner = sessionAuthorizationFixture({ fullAccess: true, at: w.account.clock.now().toISOString(), current: () => ({ profileId: w.storage.profileId(), epoch: w.storage.epoch() }) });
    w.offerSessions(owner.authorization);
    const chat = w.create();
    const first = "Start a separation dry run for 4502";
    for (const [request, entry] of [[first, "4502"], ["Do the same for 4503", "4503"]] as const) {
      w.script.push(body => {
        if (entry === "4503") assert.ok(JSON.stringify(body.input).includes(first));
        return call("start_session", { workflow: "separations", entries: [entry] });
      }, message("Started."));
      const reply = answered(await w.service().respond({ ...w.request(chat, request), approvalMode: "full-access" }, new AbortController().signal));
      assert.equal(reply.parts.at(-1)?.kind, "session");
    }
    assert.equal(owner.submitted.length, 2);
    assert.deepEqual(owner.plans.map(({ workflowId, dryRun }) => ({ workflowId, dryRun })), [
      { workflowId: "separations", dryRun: true }, { workflowId: "separations", dryRun: true },
    ]);
  } finally { await w.close(); }
});

it("proposes a separation from a singular request and starts it on yes", async () => {
  const w = await world(); try {
    const chat = w.create();
    w.script.push(call("propose_workflow_start", { workflow: "separations", entries: ["4502"], dryRun: false }), message("Ready."));
    const reply = answered(await w.send(w.request(chat, "Start a separation for document 4502")));
    assert.ok(reply.parts.some(part => part.kind === "bullets"));
    assert.equal(w.typed().submitted.length, 0);
    const approved = answered(await w.send(w.request(chat, "yes")));
    assert.ok(approved.parts.some(part => part.kind === "session"));
    assert.equal(w.typed().submitted.length, 1);
  } finally { await w.close(); }
});

it("keeps a session command from its effect once the turn's model changes during submit", async () => {
  const w = await world(); try {
    const owner = sessionAuthorizationFixture({ at: w.account.clock.now().toISOString(), current: () => ({ profileId: w.storage.profileId(), epoch: w.storage.epoch() }),
      beforeEffect: () => { w.changeModel(); return Promise.resolve(); } });
    w.offerSessions(owner.authorization);
    w.script.push(call("start_session", { workflow: "person-lookup", entries: [String(EXECUTOR_EID)] }), message("Started"));
    const refusal = result(await w.send(w.request(undefined, "Start Person Lookup"))); assert.equal(refusal.state, "no-reply"); if (refusal.state !== "no-reply") assert.fail();
    assert.equal(refusal.canRetry, false); assert.equal(owner.submitted.length, 0); assert.equal(owner.claims.all()[0]?.outcome.state, "unknown");
  } finally { await w.close(); }
});

const propose = (w: Awaited<ReturnType<typeof world>>, chat = w.create()) => {
  const input = w.request(chat, "Look these up");
  w.script.push(call("propose_workflow_start", { workflow: "person-lookup", entries: ["10000001", "10000002"], dryRun: false }), body => {
    const output = body.input.at(-1); assert.ok(output && "type" in output && output.type === "function_call_output");
    assert.deepEqual(JSON.parse(output.output), { status: "awaiting-yes", count: 2 }); return message("Ready");
  });
  return { chat, input, sent: w.send(input) };
};
const yesIn = (w: Awaited<ReturnType<typeof world>>, chat: ReturnType<typeof randomUUID>, text = "yes") => w.request(chat, text);

it("replies with the proposal parts and leaves the chat's proposal open, returning only the awaiting-yes output to the model", async () => {
  const w = await world();
  try {
    const { chat, sent } = propose(w), reply = answered(await sent), open = w.typed().owner.open(chat);
    assert.ok(open);
    assert.equal(w.counts().posts, 2);
    const kinds = reply.parts.map(part => part.kind);
    assert.ok(kinds.includes("bullets"));
    const json = JSON.stringify(reply.parts);
    assert.ok(json.includes('"kind":"bold"'));
    assert.ok(json.includes("Reply yes to start all 2 read-only runs, or tell me which to skip or change."));
    assert.equal(open.snapshot.rows.length, 2);
    assert.equal(w.typed().submitted.length, 0);
  } finally {
    await w.close();
  }
});

it("refuses a mixed-duplicate proposal after an unrecovered read refusal", async () => {
  const w = await world(); try {
    const chat = w.create();
    w.typed().separation("4502", { state: "terminal", outcome: "done", endedAt: "2026-10-12T12:00:00.000Z" });
    w.refuseTool();
    w.script.push(call(), body => {
      const output = body.input.at(-1); assert.ok(output && "type" in output && output.type === "function_call_output");
      const { error } = z.object({ error: z.string() }).parse(JSON.parse(output.output));
      assert.equal(error, "ASSISTANT_READ_UNAVAILABLE");
      return call("propose_workflow_start", { workflow: "separations", entries: ["4502", "4503"], dryRun: false });
    });
    const refusal = result(await w.send(w.request(chat, "Start both Separations runs")));
    assert.equal(refusal.state, "no-reply"); if (refusal.state !== "no-reply") assert.fail();
    assert.equal(refusal.reason, "ASSISTANT_READ_UNAVAILABLE");
    assert.equal(w.typed().owner.open(chat), undefined);
    assert.equal(w.counts().posts, 2);
    assert.equal(w.typed().submitted.length, 0);
  } finally { await w.close(); }
});

it("links the newly filed run when yes finds a duplicate beyond the included run", async () => {
  const w = await world(); try {
    const chat = w.create();
    w.typed().separation("4502", { state: "terminal", outcome: "done", endedAt: "2026-10-12T12:00:00.000Z" });
    w.script.push(call("propose_workflow_start", { workflow: "separations", entries: ["4502"], dryRun: false }));
    const initial = answered(await w.send(w.request(chat, "Start the Separations run")));
    assert.match(JSON.stringify(initial.parts), /Every row was skipped/u);
    const include = () => w.send(w.request(chat, "Include them anyway"));
    assert.match(JSON.stringify(answered(await include()).parts), /Reply yes to file it/u);

    const newlyFiled = w.typed().separation("4502", { state: "terminal", outcome: "done", endedAt: "2026-10-13T12:00:00.000Z" });
    w.restart();
    const reply = answered(await w.send(yesIn(w, chat)));
    const links = reply.parts.flatMap(part => part.kind === "text" ? part.runs.flatMap(inline => inline.kind === "link" && inline.target.kind === "run"
      ? [{ runId: inline.target.runId, label: inline.label }] : []) : []);
    assert.deepEqual(links, [{ runId: newlyFiled.envelope.runId, label: "already filed 10/13" }]);
    assert.equal(w.typed().submitted.length, 0);

    assert.match(JSON.stringify(answered(await include()).parts), /Reply yes to file it/u);
    assert.equal(w.typed().submitted.length, 0);
    await w.send(yesIn(w, chat));
    assert.equal(w.typed().submitted.length, 1);
  } finally { await w.close(); }
});

it("stores no invitation to say yes when its proposal fails to record, so a later yes is never taken as an answer", async () => {
  const w = await world();
  try {
    w.failIssue();
    const { chat, input, sent } = propose(w), envelope = await sent;
    assert.equal(envelope.receipt?.delivery, "delivery-unknown");
    assert.equal(w.typed().owner.open(chat), undefined);
    const stored = await w.service().conversation(chat);
    assert.ok(stored);
    assert.equal(stored.messages.some(message => message.payload.recording.kind === "reply"), false);
    assert.equal(JSON.stringify(stored).includes("Reply yes to"), false);
    assert.equal(stored.messages.find(message => message.id === input.messageId)?.delivery, "delivery-unknown");
  } finally {
    await w.close();
  }
});

it("answers a typed yes with Relay's own run parts, two commands and no provider call", async () => {
  const w = await world(); try {
    const { chat, sent } = propose(w); await sent; const posts = w.counts().posts;
    const reply = answered(await w.send(yesIn(w, chat)));
    assert.equal(reply.parts[0]?.kind, "answered"); assert.equal(reply.parts.filter(part => part.kind === "session").length, 2);
    assert.equal(w.typed().submitted.length, 2); assert.equal(w.counts().posts, posts);
    assert.equal(w.typed().owner.open(chat), undefined);
  } finally { await w.close(); }
});

it.each([false, true])("requires live authority before draining a queued typed yes (restarted: %s)", async restarted => {
  const w = await world();
  try {
    const { chat, sent } = propose(w);
    await sent;
    const yes = yesIn(w, chat), posts = w.counts().posts;
    const enqueue = { operation: "enqueue" as const, request: yes, expectedQueueRevision: 0 };
    if (restarted) {

      w.storage.history.changeQueue(enqueue, w.account.clock.now().toISOString(), { slug: "gpt-6.1-sol", effort: "medium" }, true);
      w.restartOwner();
    }
    assert.deepEqual(w.service().changeTurn(enqueue), { state: "updated" });
    await vi.waitFor(async () => {
      const view = await w.service().conversation(chat);
      assert.deepEqual(view?.turnQueue?.items, []);
      const turn = view?.messages.find(row => row.id === yes.messageId);
      assert.equal(turn?.delivery, restarted ? "refused" : "answered");
      assert.equal(turn?.code, restarted ? "ASSISTANT_PROPOSAL_EXPIRED" : null);
    });
    assert.equal(w.typed().submitted.length, restarted ? 0 : 2);
    assert.equal(w.counts().posts, posts);
  } finally { await w.service().closeQueuedTurns(); await w.close(); }
});

it("sends a changed answer to the model and supersedes the proposal so a later yes dispatches nothing", async () => {
  const w = await world(); try {
    const { chat, sent } = propose(w); await sent; const posts = w.counts().posts;
    w.script.push(message("Dry run it is"));
    answered(await w.send(yesIn(w, chat, "yes, but make it a dry run")));
    assert.equal(w.counts().posts, posts + 1); assert.equal(w.typed().owner.open(chat), undefined);
    w.script.push(message("Nothing pending"));
    answered(await w.send(yesIn(w, chat))); assert.equal(w.counts().posts, posts + 2); assert.equal(w.typed().submitted.length, 0);
  } finally { await w.close(); }
});

it.each(["ok", "yes please", "sure, run them"])("runs a proposal for a typed yes and never for the approving reply %s", async reply => {
  const w = await world();
  try {
    const refused = propose(w);
    await refused.sent;
    assert.equal(w.typed().submitted.length, 0);
    w.script.push(message("The operator approved, so I started both runs."));
    answered(await w.send(yesIn(w, refused.chat, reply)));
    assert.equal(w.typed().submitted.length, 0);
    const approved = propose(w);
    await approved.sent;
    answered(await w.send(yesIn(w, approved.chat)));
    assert.equal(w.typed().submitted.length, 2);
  } finally { await w.close(); }
});

it("does not dispatch again for a replayed yes, before or after a restart, or for a yes in another chat", async () => {
  const w = await world(); try {
    const { chat, sent } = propose(w); await sent;
    const other = w.create(); w.script.push(message("No proposal here"));
    answered(await w.send(yesIn(w, other))); assert.equal(w.typed().submitted.length, 0); assert.ok(w.typed().owner.open(chat));
    const yes = yesIn(w, chat); answered(await w.send(yes)); assert.equal(w.typed().submitted.length, 2);
    const posts = w.counts().posts; assert.equal((await w.send(yes)).kind, "delivery"); w.restart(); assert.equal((await w.send(yes)).kind, "delivery");
    assert.equal(w.typed().submitted.length, 2); assert.equal(w.counts().posts, posts);
  } finally { await w.close(); }
});

it("does not answer a yes once another message follows the rendered proposal", async () => {
  const w = await world(); try {
    const { chat, sent } = propose(w); await sent;
    const side = w.storage.history.accept({ ...w.storage.input(chat, "Side note"), proposalAnswer: null }); assert.ok(side.state === "accepted");
    assert.ok(w.storage.history.settle(side, { delivery: "answered", usage: { state: "measured", callCount: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      reply: { id: randomUUID(), kind: "answer", parts: [{ kind: "text", runs: [{ kind: "plain", text: "Noted" }] }], modelText: "Noted" } }, w.account.clock.now().toISOString()));
    w.script.push(message("Model handled it")); const posts = w.counts().posts;
    answered(await w.send(yesIn(w, chat)));
    assert.equal(w.counts().posts, posts + 1); assert.equal(w.typed().submitted.length, 0); assert.equal(w.typed().owner.open(chat), undefined);
  } finally { await w.close(); }
});

it("after a restart over the same storage answers the still-open proposal at most once", async () => {
  const w = await world(); try {
    const { chat, sent } = propose(w); await sent;
    w.restartOwner();
    assert.ok(w.typed().owner.open(chat));
    const yes = yesIn(w, chat), reply = answered(await w.send(yes));
    assert.equal(reply.parts[0]?.kind, "answered"); assert.equal(w.typed().submitted.length, 2); assert.equal(w.typed().owner.open(chat), undefined);
    w.restartOwner(); assert.equal((await w.send(yes)).kind, "delivery"); assert.equal(w.typed().submitted.length, 0);
    w.script.push(message("Nothing pending")); answered(await w.send(yesIn(w, chat))); assert.equal(w.typed().submitted.length, 0);
  } finally { await w.close(); }
});
it("replays no refused or delivery-unknown operator turn to the provider and keeps both locally", async () => {
  const w = await world(); try {
    const chat = w.create(), controller = new AbortController();
    w.onPost(() => controller.abort()); w.script.push(partialTextStream("incomplete"));
    assert.equal((await w.send(w.request(chat, "UNKNOWN_TURN_SENTINEL"), controller.signal)).kind, "delivery");
    w.onPost(() => {}); w.refuseTool(); w.script.push(call(), message("No data"));
    assert.equal(result(await w.send(w.request(chat, "REFUSED_TURN_SENTINEL"))).state, "no-reply");
    w.script.push(message("Answer")); answered(await w.send(w.request(chat, "Plain follow-up")));
    const serialized = JSON.stringify(w.bodies.at(-1)?.input);
    for (const sentinel of ["UNKNOWN_TURN_SENTINEL", "REFUSED_TURN_SENTINEL"]) assert.equal(serialized.includes(sentinel), false, sentinel);
    assert.ok(serialized.includes("Plain follow-up"));
    assert.deepEqual((await w.service().conversation(chat))?.messages.map(row => row.delivery), ["delivery-unknown", "refused", "answered", "settled"]);
  } finally { await w.close(); }
});
