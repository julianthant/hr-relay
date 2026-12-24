import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { TOAST_SENTENCE_MAX, toastSentence } from "../../../src/dashboard/ds/primitives/toast-model.js";
import { settingsProblemToast, settingsSaveFailure, settingsSaveProblem } from "../../../src/dashboard/surfaces/settings/editor/settings-attempt-model.js";
import { DASHBOARD_ROOTS, dashboardFiles, readRepoFile } from "./helpers/design-rules.js";
import { toastSentenceProblems, toastSentencesIn } from "./helpers/toast-sentences.js";

const ROW_SENTENCES = new Set(["src/dashboard/surfaces/settings/editor/settings-attempt-model.ts"]);

describe("toast sentences", () => {
  it("are one short sentence without a full stop at every caller", () => {
    const files = dashboardFiles(DASHBOARD_ROOTS, [".ts", ".tsx"]).filter(path => !ROW_SENTENCES.has(path) && /toast|<Notice\b/iu.test(readRepoFile(path)));
    const sentences = files.flatMap(path => toastSentencesIn(path, readRepoFile(path)));
    assert.ok(sentences.length > 40, `the scan found only ${String(sentences.length)} sentences`);
    assert.deepEqual(sentences.flatMap(sentence => toastSentenceProblems(sentence, TOAST_SENTENCE_MAX)), []);
  });

  it("reports a long sentence, a full stop and a second sentence", () => {
    const planted = 'toast({ tone: "danger", title: ok ? "This sentence is much too long to fit on one toast line" : `Could not sync ${name}.` });'
      + '<Notice tone="warning" title="Failed. Try again" />;';
    const problems = toastSentencesIn("planted.tsx", planted).flatMap(sentence => toastSentenceProblems(sentence, TOAST_SENTENCE_MAX));
    assert.deepEqual(problems.map(problem => problem.split(":")[2]?.trim().split(",")[0]), ["55 characters", "ends with a full stop", "holds more than one sentence"]);
  });

  it.each([
    ["a failed save", settingsSaveFailure()],
    ["a changed setting", settingsSaveProblem({ state: "conflict" } as Parameters<typeof settingsSaveProblem>[0])],
    ["a refused credential save", settingsSaveProblem({ state: "refused" } as Parameters<typeof settingsSaveProblem>[0], true)],
  ])("turns the Settings row for %s into one line that stays until closed", (_name, problem) => {
    assert.ok(problem);
    const toast = settingsProblemToast(problem);
    assert.equal(toast.sticky, true);
    assert.deepEqual(toastSentenceProblems({ where: "settings", text: toast.title }, TOAST_SENTENCE_MAX), []);
  });

  it("takes the first sentence of a catalog text, or the caller's own when it is too long", () => {
    assert.equal(toastSentence("The library changed. Refresh it.", "Could not save"), "The library changed");
    assert.equal(toastSentence("This one sentence is far too long to be shown on a toast.", "Could not save"), "Could not save");
  });
});
