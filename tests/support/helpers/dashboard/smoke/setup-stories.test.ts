import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { it } from "vitest";
import { operatorFailureSentence } from "../../../../../src/models/failures/error-catalog.js";
import { sceneStubPort } from "../../../fixtures/dashboard/sign-in-story-fixtures.js";
import { SETTINGS_STORIES } from "./stories/settings-stories.js";
import { SIGN_IN_STORIES } from "./stories/sign-in-stories.js";
import { storyOf } from "./story-catalogue.js";

it("shows startup refusal with Reload and no form while keeping a separate setup refusal", () => {
  const markup = renderToStaticMarkup(storyOf(SIGN_IN_STORIES, "sign-in/session/refused").render());
  assert.ok(markup.includes(operatorFailureSentence("PROFILE_AUTHORITY_UNAVAILABLE")));
  assert.match(markup, /data-start-failure-cause/u);
  assert.match(markup, /data-mock-ready="failed"/u);
  assert.match(markup, />Reload</u);
  assert.doesNotMatch(markup, /<form|Set up Relay/u);
  assert.doesNotMatch(renderToStaticMarkup(storyOf(SIGN_IN_STORIES, "sign-in/problem/browser-closure-unproved").render()), /<form/u);
});

it("keeps gallery actions pending except for declared refusals and lost replies", async () => {
  const pending = sceneStubPort({ step: "duo" });
  const lost = sceneStubPort({ step: "duo", noReply: true });
  for (const action of ["complete", "cancel"] as const) {
    const reply = pending[action]().then(() => "answered");
    assert.equal(await Promise.race([reply, new Promise(resolve => setImmediate(resolve, "pending"))]), "pending");
    await assert.rejects(lost[action](), /lost response/u);
  }
});

it("lists General, Account and Keyboard as the Settings section stories", () => {
  const ids = SETTINGS_STORIES.map(entry => entry.id).filter(id => id.startsWith("settings/section/"));
  assert.deepEqual(ids, ["settings/section/general", "settings/section/account", "settings/section/keyboard"]);
});
