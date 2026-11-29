import assert from "node:assert/strict";
import { PDFDocument } from "@cantoo/pdf-lib";
import type { AssistantScenario } from "../../../support/helpers/assistant-scenario.js";

type Observation = Parameters<AssistantScenario["turns"][number]["check"]>[0];
const pdf = (name: string, pageCount: number) => ({ name, mediaType: "application/pdf", async bytes() {
  const document = await PDFDocument.create({ updateMetadata: false });
  for (let index = 0; index < pageCount; index++) document.addPage([100, 100]);
  return document.save();
} });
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

// GitHub Actions request sizes plus 10%, rounded up.
export const pdfBatchScenarios: readonly AssistantScenario[] = [{
  name: "A ten-PDF Emergency Contact batch starts once and an eleventh attachment is refused at send",
  budget: { largestRequest: 5084, total: 10023 },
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
      assert.match(JSON.stringify(reply), /Synthetic roster · People \(Reviewed\)/u);
      assert.match(JSON.stringify(reply), /Skip OnBase filing\./u);
      assert.match(JSON.stringify(reply), /Reply yes to start all 10 runs\./u);
      assert.equal(observation.proposalStarts, 0);
    },
  }, { message: "yes", provider: [], repeatSend: true, check: started(10) }],
}, {
  name: "A 121-page PDF stays outside approval while the other PDFs start",
  budget: { largestRequest: 6487, total: 6487 },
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
  budget: { largestRequest: 1792, total: 6686 },
  pdfRoster: "saved",
  turns: [{
    message: "File these.", uploads: [first], provider: [start(1)],
    check(observation) {
      assert.deepEqual(parts(observation), [{ kind: "text", runs: [{ kind: "plain", text: "Which workflow should I use for these PDFs?" }] }]);
      assert.equal(observation.proposalStarts, 0);
    },
  }, {
    message: "File these as Emergency Contact.", provider: [start(1)],
    check(observation) {
      assert.deepEqual(parts(observation), [{ kind: "text", runs: [{ kind: "plain", text: "Should I file to OnBase or skip OnBase?" }] }]);
      assert.equal(observation.proposalStarts, 0);
    },
  }, {
    message: "Do not file to OnBase.", provider: [start(1), "Ready for review."],
    check(observation) { assert.match(JSON.stringify(parts(observation)), /Skip OnBase filing.*Reply yes to start this run/u); },
  }, { message: "yes", provider: [], check: started(1) }],
}, {
  name: "Emergency Contact refuses a non-PDF attachment in its batch",
  budget: { largestRequest: 1619, total: 1619 },
  pdfRoster: "saved",
  turns: [{
    message: "File these as Emergency Contact. Skip OnBase.", uploads: [first,
      { name: "notes.txt", mediaType: "text/plain", bytes: async () => new TextEncoder().encode("Synthetic notes") }], provider: [start(2)],
    check(observation) {
      assert.deepEqual(parts(observation), [{ kind: "text", runs: [{ kind: "plain", text: "Emergency Contact accepts PDF attachments only." }] }]);
      assert.equal(observation.proposalStarts, 0);
    },
  }],
}];
