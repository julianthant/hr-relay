import assert from "node:assert/strict";
import { PDFDocument } from "@cantoo/pdf-lib";
import { SCENARIO_PERSON, type AssistantScenario } from "../../../support/helpers/assistant-scenario.js";

type Observation = Parameters<AssistantScenario["turns"][number]["check"]>[0];
export const pdf = (name: string, pageCount: number) => ({ name, mediaType: "application/pdf", async bytes() {
  const document = await PDFDocument.create({ updateMetadata: false });
  for (let index = 0; index < pageCount; index++) document.addPage([100, 100]);
  return document.save();
} });
const old = pdf("old.pdf", 1);
const first = pdf("scan-1.pdf", 1), second = pdf("scan-2.pdf", 2);
const scans = [first, second, ...Array.from({ length: 8 }, (_, index) => pdf(`scan-${String(index + 3)}.pdf`, index + 3))];
const start = (count: number) => ({ tool: "propose_workflow_start", args: { workflow: "emergency-contact", dryRun: false,
  entries: Array.from({ length: count }, (_, index) => `[[A${String(index + 1)}.g1]]`) } });
function parts({ envelope }: Observation) {
  assert.ok(envelope.kind === "result" && envelope.result.state === "answered", JSON.stringify(envelope));
  return envelope.result.reply.parts;
}
function started(count: number) {
  return (observation: Observation) => {
    const ids = parts(observation).flatMap(part => part.kind === "session" ? [part.runId] : []);
    assert.equal(ids.length, count);
    assert.equal(new Set(ids).size, count);
    assert.equal(observation.proposalStarts, count);
    assert.equal(observation.requests.length, 0);
  };
}

function nothingStarted(observation: Observation) {
  assert.deepEqual(parts(observation), [{ kind: "text", runs: [{ kind: "plain", text: "Nothing was started." }] }]);
  assert.equal(observation.proposalStarts, 0);
  assert.equal(observation.sessionStarts, 0);
  assert.equal(observation.requests.length, 0);
}

function asksForWorkflow(observation: Observation) {
  assert.deepEqual(parts(observation), [{ kind: "text", runs: [{ kind: "plain", text: "Which workflow should I use for these PDFs?" }] }]);
  assert.equal(observation.proposalStarts, 0);
}

function asksForOnbase(observation: Observation) {
  assert.deepEqual(parts(observation), [{ kind: "text", runs: [{ kind: "plain", text: "Should I file to OnBase or skip OnBase?" }] }]);
  assert.equal(observation.proposalStarts, 0);
}

function asksForPdfs(observation: Observation) {
  assert.deepEqual(parts(observation), [{ kind: "text", runs: [{ kind: "plain", text: "Attach the PDFs to start Emergency Contact." }] }]);
  assert.equal(observation.proposalStarts, 0);
  assert.equal(observation.sessionStarts, 0);
  assert.doesNotMatch(JSON.stringify(observation.requests), /"input_file"/u);
}

const lookup = { tool: "propose_workflow_start", args: { workflow: "person-lookup", entries: ["[[E1.g1]]"], dryRun: false } };

export const pdfBatchScenarios: readonly AssistantScenario[] = [{
  name: "A ten-PDF Emergency Contact batch starts once and an eleventh attachment is refused at send",
  budget: { largestRequest: 4894, total: 9645 },
  pdfRoster: "saved",
  turns: [{
    message: "File these as Emergency Contact. Skip OnBase.", uploads: [...scans, pdf("extra.pdf", 1)], provider: [],
    check({ envelope, requests, proposalStarts }) {
      assert.ok(envelope.kind === "result" && envelope.result.state === "no-reply");
      assert.equal(envelope.result.reason, "ASSISTANT_INVALID");
      assert.equal(requests.length, 0);
      assert.equal(proposalStarts, 0);
    },
  }, {
    message: "File these as Emergency Contact. Skip OnBase.", uploads: scans, provider: [start(10), "Ready for review."],
    check(observation) {
      const reply = parts(observation), rows = reply.find(part => part.kind === "bullets");
      assert.deepEqual(rows?.items, scans.map(({ name }, index) => [{ kind: "value", value: name },
        { kind: "plain", text: ` · ${String(index + 1)} ${index === 0 ? "page" : "pages"}` }]));
      assert.match(JSON.stringify(reply), /Synthetic roster · People/u);
      assert.match(JSON.stringify(reply), /Skip OnBase filing\./u);
      assert.match(JSON.stringify(reply), /Reply yes to start all 10 runs\./u);
      assert.equal(observation.proposalStarts, 0);
    },
  }, { message: "yes", provider: [], repeatSend: true, check: started(10) }],
}, {
  name: "A 121-page PDF stays outside approval while the other PDFs start",
  budget: { largestRequest: 6298, total: 6298 },
  pdfRoster: "saved",
  turns: [{
    message: "File these as Emergency Contact. File to OnBase.", uploads: [first, pdf("oversized.pdf", 121), second], provider: [start(3)],
    check(observation) {
      const reply = JSON.stringify(parts(observation));
      assert.match(reply, /oversized\.pdf.*121 pages.*Over the 120-page limit/u);
      assert.match(reply, /File to OnBase\./u);
      assert.match(reply, /Reply yes to start all 2 runs\./u);
      assert.equal(observation.proposalStarts, 0);
    },
  }, { message: "yes", provider: [], check: started(2) }],
}, {
  name: "The attached batch needs the operator to name Emergency Contact and choose OnBase",
  budget: { largestRequest: 1615, total: 5966 },
  pdfRoster: "saved",
  turns: [{
    message: "File these as Emergency Contact.", uploads: [first], provider: [start(1)],
    check: asksForOnbase,
  }, {
    message: "Do not file to OnBase.", provider: [start(1)], check: asksForWorkflow,
  }, {
    message: "File these as Emergency Contact. Do not file to OnBase.", provider: [start(1), "Ready for review."],
    check(observation) { assert.match(JSON.stringify(parts(observation)), /Skip OnBase filing.*Reply yes to start this run/u); },
  }, { message: "yes", provider: [], check: started(1) }],
}, {
  name: "A workflow name in a question does not select it for the attached batch",
  budget: { largestRequest: 1408, total: 1408 },
  pdfRoster: "saved",
  turns: [{
    message: "Which workflow should I use for these Emergency Contact forms? Skip OnBase.",
    uploads: [first], provider: [start(1)], check: asksForWorkflow,
  }],
}, {
  name: "An unnamed PDF batch cannot acquire a workflow from follow-up model calls",
  budget: { largestRequest: 1504, total: 4347 },
  pdfRoster: "saved",
  turns: [{
    message: `File these for ${SCENARIO_PERSON.eid}.`, uploads: [first], provider: [start(1)], check: asksForWorkflow,
  }, {
    message: "Use the workflow you think fits.", provider: [lookup], check: asksForWorkflow,
  }, {
    message: "Is Person Lookup the right workflow here?", provider: [lookup], check: asksForWorkflow,
  }],
}, {
  name: "After a filing reversal, both choices must be stated in the latest message",
  budget: { largestRequest: 1665, total: 7570 },
  pdfRoster: "saved",
  turns: [{
    message: "File these as Emergency Contact. File to OnBase.", uploads: [first], provider: ["I see the PDF."],
    check(observation) { assert.equal(observation.proposalStarts, 0); },
  }, {
    message: "File to OnBase. Actually, skip it.", provider: [start(1)], check: asksForOnbase,
  }, {
    message: "Skip OnBase.", provider: [start(1)], check: asksForWorkflow,
  }, {
    message: "File these as Emergency Contact. Skip OnBase.", provider: [start(1), "Ready for review."],
    check(observation) { assert.match(JSON.stringify(parts(observation)), /Skip OnBase filing.*Reply yes to start this run/u); },
  }, { message: "yes", provider: [], check: started(1) }],
}, {
  name: "An attached batch accepts only one unambiguous OnBase choice",
  budget: { largestRequest: 2193, total: 23171 },
  pdfRoster: "saved",
  turns: [
    ...[
      "File to OnBase. Don’t file to OnBase after all.",
      "File to OnBase. On second thought, skip OnBase.",
      "Skip OnBase. File to OnBase after all.",
      "File to OnBase. Skip OnBase for this batch.",
      "File to OnBase. Actually, skip it.",
      "Skip OnBase. Instead, file to OnBase.",
      "File to OnBase. File to OnBase.",
      "File to OnBase. I changed my mind.",
      "File to OnBase. I changed my mind. Skip OnBase.",
      "File to OnBase. Is that the right choice?",
      "File to OnBase. File these as Emergency Contact.",
    ].map((filing, index) => ({ message: `Use Emergency Contact. ${filing}`, ...(index === 0 ? { uploads: [first] } : {}),
      provider: [start(1)], check: asksForOnbase })),
    { message: "File to OnBase. Use Emergency Contact.", provider: [start(1), "Ready for review."],
      check(observation) {
        assert.match(JSON.stringify(parts(observation)), /File to OnBase.*Reply yes to start this run/u);
        assert.equal(observation.proposalStarts, 0);
      } },
  ],
}, {
  name: "A later operator message clears the earlier OnBase choice until explicitly restated",
  budget: { largestRequest: 1839, total: 16013 },
  pdfRoster: "saved",
  turns: [{
    message: "File these as Emergency Contact. File to OnBase.", uploads: [first], provider: [start(1), "Ready for review."],
    check(observation) { assert.match(JSON.stringify(parts(observation)), /File to OnBase.*Reply yes to start this run/u); },
  }, {
    message: "File these as Emergency Contact. Actually, skip it.", provider: [start(1)], check: asksForOnbase,
  }, {
    message: "File these as Emergency Contact. File to OnBase.", provider: [start(1), "Ready for review."],
    check(observation) { assert.match(JSON.stringify(parts(observation)), /File to OnBase.*Reply yes to start this run/u); },
  }, {
    message: "File these as Emergency Contact. Same OnBase setting as before.", provider: [start(1)], check: asksForOnbase,
  }, {
    message: "File these as Emergency Contact. Skip OnBase.", provider: [start(1), "Ready for review."],
    check(observation) { assert.match(JSON.stringify(parts(observation)), /Skip OnBase filing.*Reply yes to start this run/u); },
  }, { message: "yes", provider: [], check: started(1) }, {
    message: `Look up ${SCENARIO_PERSON.eid}.`, provider: [lookup, "Lookup is ready for review."],
    check(observation) {
      assert.match(JSON.stringify(parts(observation)), /Start Person Lookup/u);
      assert.equal(observation.proposalStarts, 1);
    },
  }],
}, {
  name: "Only the latest workflow selection can authorize a proposal for an open PDF batch",
  budget: { largestRequest: 1792, total: 12771 },
  pdfRoster: "saved",
  turns: [{
    message: "File these as Emergency Contact.", uploads: [first], provider: [start(1)], check: asksForOnbase,
  }, {
    message: "Use Person Lookup. Skip OnBase.", provider: [start(1)], check: asksForWorkflow,
  }, {
    message: `File these as Emergency Contact, but instead, run Person Lookup. For ${SCENARIO_PERSON.eid}. Skip OnBase.`,
    provider: [start(1)], check: asksForWorkflow,
  }, {
    message: "Actually, use Person Lookup.", provider: [start(1)], check: asksForWorkflow,
  }, {
    message: "Actually, use Person Lookup.", provider: [lookup, "Lookup is ready for review."],
    check(observation) {
      assert.match(JSON.stringify(parts(observation)), /Start Person Lookup/u);
      assert.equal(observation.proposalStarts, 0);
    },
  }, {
    message: "File these as Emergency Contact. Instead, run Person Lookup.", provider: [lookup, "Lookup is ready for review."],
    check(observation) {
      assert.match(JSON.stringify(parts(observation)), /Start Person Lookup/u);
      assert.equal(observation.proposalStarts, 0);
    },
  }],
}, {
  name: "Emergency Contact refuses a non-PDF attachment in its batch",
  budget: { largestRequest: 1430, total: 1430 },
  pdfRoster: "saved",
  turns: [{
    message: "File these as Emergency Contact. Skip OnBase.", uploads: [first,
      { name: "notes.txt", mediaType: "text/plain", bytes: async () => new TextEncoder().encode("Synthetic notes") }], provider: [start(2)],
    check(observation) {
      assert.deepEqual(parts(observation), [{ kind: "text", runs: [{ kind: "plain", text: "Emergency Contact accepts PDF attachments only." }] }]);
      assert.equal(observation.proposalStarts, 0);
    },
  }],
}, {
  name: "A message that lost its PDF never falls back to an earlier PDF, also with Full access",
  budget: { largestRequest: 1800, total: 5400 },
  pdfRoster: "saved",
  turns: [{
    message: "Keep this form for later.", uploads: [first], provider: ["I see the PDF."],
    check(observation) {
      assert.equal(observation.proposalStarts, 0);
      assert.match(JSON.stringify(observation.requests), /"input_file"/u);
    },
  }, {
    message: "File this as Emergency Contact. Skip OnBase.", attachmentsLeftOut: true, repeatSend: true, approvalMode: "full-access", fullAccess: true,
    provider: [start(1)], check: asksForPdfs,
  }, {
    message: "File this as Emergency Contact. Skip OnBase.", approvalMode: "full-access", provider: [start(1)], check: asksForPdfs,
  }],
}, {
  name: "Do it with a corrected PDF waits for review of the new file",
  budget: { largestRequest: 2400, total: 11000 },
  pdfRoster: "saved",
  turns: [{
    message: "File this as Emergency Contact. Skip OnBase.", uploads: [old], provider: [start(1), "Ready for review."],
    check(observation) { assert.match(JSON.stringify(parts(observation)), /old\.pdf.*Reply yes to start this run/u); },
  }, {
    message: "do it", uploads: [second], provider: [], check: nothingStarted,
  }, {
    message: "Skip OnBase.", provider: [start(1)], check: asksForWorkflow,
  }, {
    message: "File this as Emergency Contact. Skip OnBase.",
    provider: [{ tool: start(1).tool, args: { ...start(1).args, entries: ["[[A2.g1]]"] } }, "Ready for review."],
    check(observation) {
      const proposal = JSON.stringify(parts(observation));
      assert.match(proposal, /scan-2\.pdf.*Reply yes to start this run/u);
      assert.doesNotMatch(proposal, /old\.pdf/u);
      assert.equal(observation.proposalStarts, 0);
    },
  }, { message: "yes", provider: [], check: started(1) }],
}, {
  name: "A yes that lost its corrected PDF files nothing and closes the open proposal",
  budget: { largestRequest: 1900, total: 7200 },
  pdfRoster: "saved",
  turns: [{
    message: "File this as Emergency Contact. Skip OnBase.", uploads: [old], provider: [start(1), "Ready for review."],
    check(observation) { assert.match(JSON.stringify(parts(observation)), /old\.pdf.*Reply yes to start this run/u); },
  }, {
    message: "do it", attachmentsLeftOut: true, repeatSend: true, provider: [], check: nothingStarted,
  }, {
    message: "yes", provider: [start(1)], check: asksForPdfs,
  }],
}, ...[false, true].map(leftOut => ({
  name: leftOut ? "Include them anyway sent with a file that was left out proposes nothing and closes the open proposal"
    : "Include them anyway with an attachment closes the open proposal without including duplicates",
  budget: { largestRequest: 1600, total: 4800 },
  guard: { previous: [["4502", { state: "terminal", outcome: "done", endedAt: "2026-10-12T12:00:00.000Z" }]] },
  turns: [{
    message: "Start Separations for 4502 and 4503.",
    provider: [{ tool: "propose_workflow_start", args: { workflow: "separations", entries: ["4502", "4503"], dryRun: false } }],
    check(observation) {
      assert.match(JSON.stringify(parts(observation)), /4502.*Reply yes to file it/u);
      assert.equal(observation.proposalStarts, 0);
    },
  }, {
    message: "Include them anyway", provider: ["Which documents should I include?"],
    ...(leftOut ? { attachmentsLeftOut: true as const } : { uploads: [{ name: "note.txt", mediaType: "text/plain", bytes: async () => new TextEncoder().encode("Correction") }] }),
    check(observation) {
      assert.deepEqual(parts(observation), [{ kind: "text", runs: [{ kind: "plain", text: "Which documents should I include?" }] }]);
      assert.equal(observation.proposalStarts, 0);
    },
  }, {
    message: "yes", provider: ["There is no open proposal."],
    check(observation) { assert.equal(observation.proposalStarts, 0); },
  }],
} satisfies AssistantScenario))];
