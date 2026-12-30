import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { ActionDescriptorWireSchema } from "../../../../../src/models/dashboard/actions.js";
import { parkedWriteDecision } from "../../../../../src/backend/runs/queries/run-detail/gate-park.js";
import { parkedWriteRecordId } from "../../../../../src/backend/runs/decisions/decision-catalog.js";

const writeTarget = { writeIntentId: "11111111-1111-4111-8111-111111111111", intentGeneration: 1, writeAttemptId: "22222222-2222-4222-8222-222222222222",
  bindingProofDigest: "a".repeat(64), occurrenceKeyDigest: "b".repeat(64) };
const confirmOf = (key: string) => ({ title: `${key} title`, confirmLabel: key, tone: "neutral" as const });
const action = (key: string, command: string) => ActionDescriptorWireSchema.parse({ key, label: key, intent: "neutral", placement: ["footer"], kind: "command", command, expectedVersion: 3, writeTarget, confirm: confirmOf(key) });
const RECHECK = action("confirm-write-saved", "recheck-write"), ABSENT = action("resolve-write-absent", "resolve-write-absent");
const QUEUED_CHECK = action("read-back-check-again", "recheck-write");
const FAIL = action("fail-read-back", "fail-read-back");
const HELD = { ...RECHECK, key: "check-parked-write", command: "check-parked-write" as const, confirm: confirmOf("check-parked-write") };
const TERMINATION = { taskId: "ucpath/create-termination", parkedCode: "ambiguous", readBack: false, acceptsTransactionId: true };
const KUALI = { taskId: "kuali/save-separation-finalization", parkedCode: "unknown", readBack: false, acceptsTransactionId: false };

describe("parkedWriteDecision", () => {
  it("asks whether the termination saved in UCPath: Saved re-reads the typed transaction, Not saved confirms absence", () => {
    const decision = parkedWriteDecision(TERMINATION, [RECHECK, ABSENT]);
    assert.equal(decision.type, "write-parked");
    assert.equal(decision.title, "Did the termination save in UCPath?");
    assert.equal(decision.context, "Submit did not confirm. Check Smart HR Transactions in UCPath.");
    assert.equal(decision.choiceLabel, "Answer");
    assert.deepEqual(decision.options.map(({ id, label, send, recommended }) => [id, label, send, recommended]), [
      ["saved", "Saved in UCPath", { via: "action", actionKey: "confirm-write-saved" }, true],
      ["not-saved", "Not saved, file it again", { via: "action", actionKey: "resolve-write-absent" }, undefined],
    ]);
    assert.deepEqual(decision.options[0]?.input, { kind: "text", label: "Transaction number", placeholder: "T00000000", pattern: "^T\\d{6,}$" });
    assert.equal(decision.options[1]?.input, undefined);
    assert.deepEqual(decision.options.map(({ hint }) => hint), ["Relay verifies this number first.", undefined]);
    assert.deepEqual(decision.options.map(({ confirm }) => confirm), [confirmOf("confirm-write-saved"), confirmOf("resolve-write-absent")]);
  });

  it("requires at least six digits in the served termination number", () => {
    const input = parkedWriteDecision(TERMINATION, [RECHECK]).options[0]?.input;
    assert.ok(input?.kind === "text" && input.pattern);
    const pattern = new RegExp(input.pattern, "u");
    assert.equal(pattern.test("T12345"), false);
    assert.equal(pattern.test("T123456"), true);
  });

  it("names the parked HR inquiry without serving an absence answer", () => {
    const decision = parkedWriteDecision({ ...KUALI, taskId: "servicenow/submit-inquiry" }, [RECHECK, HELD]);
    assert.equal(decision.title, "Did the HR inquiry save in ServiceNow?");
    assert.equal(decision.context, "Check the inquiry and its PDF in ServiceNow");
    assert.deepEqual(decision.options.map(({ id }) => id), ["check-again", "saved"]);
    assert.equal(decision.options[1]?.hint, "Saved leaves the save unresolved");
    const active = parkedWriteDecision({ ...KUALI, taskId: "servicenow/submit-inquiry" }, [RECHECK, HELD, FAIL]);
    assert.deepEqual(active.options.map(({ id }) => id), ["check-again", "saved", "mark-as-failed"]);
  });

  it("names the parked pay rule without serving an absence answer", () => {
    const decision = parkedWriteDecision({ ...KUALI, taskId: "new-kronos/save-pay-rule" }, [RECHECK, HELD]);
    assert.equal(decision.title, "Did the pay rule save in New Kronos?");
    assert.equal(decision.context, "Check the pay rule in New Kronos People");
    assert.deepEqual(decision.options.map(({ id }) => id), ["check-again", "saved"]);
  });

  it.each([
    ["ucpath/save-sct-draft", "salary cost transfer draft", "Check the draft in Review Salary Cost Transfer"],
    ["ucpath/create-sct-redistribution", "salary cost transfer redistribution", "Check the redistribution groups in UCPath"],
    ["ucpath/save-sct-validation", "salary cost transfer validation", "Check the saved validation in UCPath"],
    ["ucpath/submit-sct", "salary cost transfer", "Check the submission status in UCPath"],
  ])("names %s without serving an absence answer", (taskId, record, context) => {
    const decision = parkedWriteDecision({ ...KUALI, taskId }, [RECHECK, HELD]);
    assert.equal(decision.title, `Did the ${record} save in UCPath?`);
    assert.equal(decision.context, context);
    assert.deepEqual(decision.options.map(({ id }) => id), ["check-again", "saved"]);
  });

  it("asks a Kuali save without a number, and serves no Check again that would repeat Saved", () => {
    const decision = parkedWriteDecision(KUALI, [RECHECK, ABSENT]);
    assert.equal(decision.type, "write-unknown");
    assert.equal(decision.title, "Did the separation document save in Kuali?");
    assert.equal(decision.context, "Save did not confirm. Check the separation document in Kuali.");
    assert.deepEqual(decision.options.map(({ id, label, recommended }) => [id, label, recommended]), [
      ["saved", "Saved in Kuali", true], ["not-saved", "Not saved, save it again", undefined]]);
    assert.equal(decision.options[0]?.input, undefined, "Kuali issues no number; Relay re-reads the document");
    assert.equal(decision.options[0]?.hint, "Relay checks for a match and records confirmation.");
  });

  it("says that a PayPath Saved answer stays parked", () => {
    const paypath = { ...KUALI, taskId: "ucpath/submit-paypath-work-study" };
    for (const readBack of [false, true]) {
      const saved = parkedWriteDecision({ ...paypath, readBack }, [RECHECK, ABSENT]).options.find(({ id }) => id === "saved");
      assert.equal(saved?.hint, "Saved leaves the save unresolved");
    }
  });

  it.each([false, true])("recommends only Check again for a Saved choice that stays parked with Check again served=%s", held => {
    const actions = [{ ...RECHECK, detail: "Saved leaves the save unresolved" }, ABSENT, ...(held ? [HELD] : [])];
    const decision = parkedWriteDecision(KUALI, actions);
    assert.deepEqual(decision.options.filter(({ recommended }) => recommended).map(({ id }) => id), held ? ["check-again"] : []);
  });

  it("offers Check again first only as the held UCPath check, which files nothing", () => {
    const decision = parkedWriteDecision(TERMINATION, [RECHECK, ABSENT, HELD]);
    assert.deepEqual(decision.options.map(({ id, recommended }) => [id, recommended]), [["check-again", undefined], ["saved", true], ["not-saved", undefined]]);
    assert.deepEqual(decision.options[0]?.send, { via: "action", actionKey: "check-parked-write" });
    assert.equal(decision.options[0]?.hint, "Files nothing.");
    assert.deepEqual(decision.options[0]?.confirm, confirmOf("check-parked-write"));
  });

  it("names the record by its display-safe identifier, like the frames", () => {
    assert.equal(parkedWriteDecision({ ...TERMINATION, recordId: "10807012" }, [RECHECK, ABSENT]).context, "Submit did not confirm. Check Smart HR Transactions for 10807012.");
    assert.equal(parkedWriteDecision({ ...KUALI, recordId: "SIM-48216" }, [RECHECK, ABSENT]).context, "Save did not confirm. Check document SIM-48216 in Kuali.");
  });

  it("says the system accepted the write but its status could not be read when the saved-effect read failed", () => {
    const decision = parkedWriteDecision({ ...TERMINATION, readBack: true, recordId: "10807012" }, [QUEUED_CHECK, RECHECK, ABSENT, FAIL]);
    assert.equal(decision.title, "Termination saved, but the read-back failed");
    assert.equal(decision.context, "UCPath accepted the submit; status unreadable. Check Smart HR Transactions for 10807012.");
    assert.deepEqual(decision.options.map(({ label, send, recommended }) => [label, send, recommended]), [
      ["Check again", { via: "action", actionKey: "read-back-check-again" }, true],
      ["Checked by hand, continue", { via: "action", actionKey: "confirm-write-saved" }, undefined],
      ["Withdrawn in UCPath, file again", { via: "action", actionKey: "resolve-write-absent" }, undefined],
      ["Mark as failed", { via: "action", actionKey: "fail-read-back" }, undefined],
    ]);
    assert.equal(decision.options[0]?.input, undefined);
    const held = parkedWriteDecision({ ...TERMINATION, readBack: true }, [RECHECK, ABSENT, HELD, FAIL]);
    assert.deepEqual(held.options[0]?.send, { via: "action", actionKey: "check-parked-write" });
  });

  it("names the written system and omits file again when the fresh read is unavailable", () => {
    const readBack = { ...KUALI, readBack: true };
    assert.equal(parkedWriteDecision(readBack, [RECHECK, ABSENT, QUEUED_CHECK, FAIL]).options[2]?.label, "Withdrawn in Kuali, file again");
    assert.deepEqual(parkedWriteDecision(readBack, [RECHECK, QUEUED_CHECK, FAIL]).options.map(({ label }) => label),
      ["Check again", "Checked by hand, continue", "Mark as failed"]);
  });

  it("reads the identifier only from the declared key segment, never a date, and refuses a declared key without it", () => {
    assert.equal(parkedWriteRecordId("ucpath/create-termination", "ucpath:termination|10807012|2031-04-25"), "10807012");
    assert.equal(parkedWriteRecordId("kuali/save-separation-finalization", "kuali:SIM-48216|finalization|T00042871"), "SIM-48216");
    assert.equal(parkedWriteRecordId("ucpath/save-emergency-contact", "ucpath:emergency-contact|" + "a".repeat(64)), undefined);
    assert.equal(parkedWriteRecordId("ucpath/terminate-person", "anything"), undefined);
    assert.throws(() => parkedWriteRecordId("kuali/save-separation-finalization", "other:SIM-48216|finalization"), /PARKED_WRITE_KEY_IDENTIFIER_MISSING/u);
  });

  it("never settles from the answer alone or retries it, and offers Mark as failed last", () => {
    for (const declared of [TERMINATION, KUALI]) {
      const decision = parkedWriteDecision(declared, [FAIL, RECHECK, ABSENT, HELD]);
      for (const option of decision.options) {
        assert.equal(option.send.via, "action", `${option.id} sends only a served write-resolution descriptor`);
        assert.ok(option.send.via === "action" && ["check-parked-write", "confirm-write-saved", "resolve-write-absent", "fail-read-back"].includes(option.send.actionKey), option.id);
      }
      assert.ok(decision.options.every(({ id }) => !["retry", "add-note"].includes(id)));
      const last = decision.options.at(-1);
      assert.deepEqual([last?.id, last?.recommended], ["mark-as-failed", undefined]);
    }
  });

  it.each([
    ["a parked write", TERMINATION],
    ["an unknown write", KUALI],
    ["a failed read-back", { ...TERMINATION, readBack: true }],
    ["an unregistered task", { ...TERMINATION, taskId: "ucpath/terminate-person", acceptsTransactionId: false }],
  ])("promises no new save for %s once its batch is stopped", (_name, declared) => {
    const notSaved = (batchStopped: boolean) => parkedWriteDecision({ ...declared, batchStopped }, [RECHECK, ABSENT]).options.find(({ id }) => id === "not-saved");
    const stopped = notSaved(true);
    assert.equal(stopped?.label, "Not saved");
    assert.equal(stopped.hint, "Files nothing; the batch was stopped.");
    assert.match(notSaved(false)?.label ?? "", /again$/u);
  });

  it("names the Oath Signature record without offering an absence answer or exposing the employee key", () => {
    const taskId = "ucpath/save-oath-signature";
    const decision = parkedWriteDecision({ taskId, parkedCode: "unknown", readBack: false, acceptsTransactionId: false }, [RECHECK, HELD]);
    assert.equal(decision.title, "Did the Oath Signature date save in UCPath?");
    assert.equal(decision.context, "Save did not confirm. Check the employee's Oath Signature in Person Profile in UCPath.");
    assert.deepEqual(decision.options.map(({ id }) => id), ["check-again", "saved"]);
    assert.equal(decision.options[1]?.hint, "Relay checks for a match and records confirmation.");
    assert.equal(parkedWriteRecordId(taskId, "ucpath:oath-signature|10000001"), undefined);
  });

  it("names the compensation transaction without offering an absence answer", () => {
    const decision = parkedWriteDecision({ taskId: "ucpath/submit-compensation", parkedCode: "unknown", readBack: false, acceptsTransactionId: false }, [RECHECK, HELD]);
    assert.equal(decision.title, "Did the compensation transaction save in UCPath?");
    assert.equal(decision.context, "Submit did not confirm. Check the employee's PayPath transaction in UCPath.");
    assert.deepEqual(decision.options.map(({ id }) => id), ["check-again", "saved"]);
  });

  it("omits an answer whose command is not served", () => {
    assert.deepEqual(parkedWriteDecision(TERMINATION, [ABSENT]).options.map(({ id }) => id), ["not-saved"]);
  });

  it("keeps a parked write of an unregistered task answerable in the catalog's general wording", () => {
    const decision = parkedWriteDecision({ ...TERMINATION, taskId: "ucpath/terminate-person", acceptsTransactionId: false }, [RECHECK, ABSENT]);
    assert.equal(decision.title, "Did the write save?");
    assert.equal(decision.context, undefined);
    assert.deepEqual(decision.options.map(({ id, label, hint }) => [id, label, hint]), [
      ["saved", "Saved", "Relay checks for a match and records confirmation."],
      ["not-saved", "Not saved, write it again", undefined],
    ]);
  });
});
