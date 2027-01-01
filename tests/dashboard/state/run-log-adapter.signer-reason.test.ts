// @vitest-environment jsdom
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "vitest";
import { projectRunLogs } from "../../../src/dashboard/state/run-wiring-adapter.js";
import { LogDecisionBlock } from "../../../src/dashboard/surfaces/run-detail/logs/log-decision.js";
import { logPlainText } from "../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";
import { failure, failureNative, header, step, STEPS, type Fields } from "../../support/fixtures/dashboard/run-log-panel.js";

const SIGNER_REASON = "The I-9 audit did not establish whether Section 2 was signed. No profile was created.";
const LOOKUP_REASON = "The I-9 lookup did not establish a result for this hire.";
const SIGNER_DISPLAY = { title: "Look up I-9 profile", observation: SIGNER_REASON };
const FAILED_HIRE = header({ workflowId: "onboarding", status: "failed" });
function signerSteps(fields: Fields = {}, detailHeader = FAILED_HIRE) {
  const nodeId = "i9-lookup";
  return projectRunLogs(failure({ workflowId: "onboarding", code: "ONBOARDING_I9_LOOKUP_UNRESOLVED", nodeId, native: failureNative({ nodeId }), display: SIGNER_DISPLAY, ...fields },
    { header: detailHeader }, [...STEPS, step(nodeId)]), { artifactUrl: () => "unused" }).steps;
}

describe("signer failure reasons in Logs", () => {
  it.each([
    ["I9_AUDIT_INCONCLUSIVE", SIGNER_REASON], ["I9_SEARCH_INCOMPLETE_RECORD", "I-9 search found only records awaiting completion of Section 1 or Section 2. No profile was created."],
    ["I9_LOOKUP_AMBIGUOUS", "I-9 search did not find exactly one employee with this name. No profile was created."],
    ["I9_LOOKUP_FAILED", "The I-9 record could not be read. Review the page before retrying. No profile was created."],
  ])("shows the served %s signer reason only for the matching Onboarding failure", (_code, reason) => {
    const observed = (observation: string): Fields => ({ display: { ...SIGNER_DISPLAY, observation } });
    const text = (fields: Fields = {}, detailHeader = FAILED_HIRE) => logPlainText(signerSteps({ ...observed(reason), ...fields }, detailHeader));
    for (const line of [reason, "No changes were made by this step."]) assert.ok(text().includes(line));
    for (const fallback of [
      text({ display: undefined, summary: reason }), text({ nodeId: "job-summary", native: failureNative() }),
      text(observed(`${reason} Untrusted record text.`)), text(observed("I-9 sign-in failed. No profile was created.")),
      text(observed(`${LOOKUP_REASON} No profile was created. The delegated I-9 lookup reason could not be verified.`)), text({}, { ...FAILED_HIRE, workflowUnavailable: true }),
    ]) {
      assert.ok(fallback.includes(`${LOOKUP_REASON} No profile was created.`));
      assert.ok(!fallback.includes(reason));
      assert.doesNotMatch(fallback, /Untrusted record text|I-9 sign-in failed|could not be verified/u);
    }
  });

  it.each([
    ["prepared", "A change was prepared but not sent.", "failed", "unverified"],
    ["attempting", "The change may not have been sent.", "failed", "older"],
    ["committed", "The change was saved but not confirmed.", "failed", "verified"],
    ["verified", "The change was saved and read back.", "failed", "older"],
    ["unknown", "The result is unknown. Check the system before continuing.", "unconfirmed", "older"],
  ])("renders safe signer failure copy for %s writes with %s caution (%s, %s evidence)", (writeState, caution, state, evidence) => {
    const withheld = "Synthetic Withheld Signer and SYNTHETIC-I9-PROFILE";
    const display = evidence === "older" ? undefined : { ...SIGNER_DISPLAY, attemptedAction: SIGNER_DISPLAY.title, lastCompleted: "Check UCPath duplicate identity",
      observation: evidence === "verified" ? SIGNER_REASON : `${withheld}. The delegated I-9 lookup reason could not be verified.` };
    const entry = signerSteps({ writeState, display, summary: withheld, decision: {
      type: writeState === "committed" || writeState === "verified" ? "failed-after-write" : "failed-retryable", title: "A step failed", choiceLabel: "Next step", options: [],
    } }).flatMap(step => step.entries).find(entry => entry.kind === "decision");
    assert.ok(entry?.kind === "decision");
    const host = document.createRange().createContextualFragment(renderToStaticMarkup(createElement(LogDecisionBlock, { decision: entry.decision })));
    const card = host.querySelector("form");
    assert.ok(card);
    assert.equal(card.querySelector("h4")?.textContent, display?.title ?? "Step could not be completed");
    assert.equal(card.querySelector("p")?.textContent, `${LOOKUP_REASON} ${caution}`);
    assert.equal(host.firstElementChild?.getAttribute("data-decision-state"), state);
    assert.equal(card.querySelector(".log-attempted") === null, true);
    assert.doesNotMatch(card.textContent ?? "", /While trying to/u);
    assert.equal(card.textContent?.split(SIGNER_DISPLAY.title).length, display ? 2 : 1);
    assert.equal(card.querySelector(".log-last-completed")?.textContent, display && "Last completed · Check UCPath duplicate identity");
    assert.doesNotMatch(card.innerHTML, /No profile was created|No changes were made|Retry step|Section 2 was signed|Synthetic Withheld Signer|SYNTHETIC-I9-PROFILE/u);
  });
});
