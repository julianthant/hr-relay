import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { it } from "vitest";
import { operatorFailureSentence } from "../../../../../src/models/failures/error-catalog.js";
import { sceneStubPort } from "../../../fixtures/dashboard/sign-in-story-fixtures.js";
import { DESKTOP_VIEWPORTS } from "./dashboard-page.js";
import { CATALOGUE } from "./stories/catalogue.js";
import { SETTINGS_STORIES } from "./stories/settings-stories.js";
import { SIGN_IN_STORIES } from "./stories/sign-in-stories.js";
import { storyOf } from "./story-catalogue.js";

it("shows startup refusal with Reload and no form while keeping a separate setup refusal", () => {
  const markup = renderToStaticMarkup(storyOf(SIGN_IN_STORIES, "sign-in/session/refused").render());
  assert.ok(markup.replaceAll(/<[^>]+>/gu, "").includes(operatorFailureSentence("PROFILE_AUTHORITY_UNAVAILABLE")));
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

it("runs every passing gallery story before recorded breaks in each viewport", () => {
  const file = new URL("../../../../smoke/dashboard-states.gallery.ts", import.meta.url);
  const source = ts.createSourceFile(file.pathname, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
  const viewports = source.statements.filter(ts.isForOfStatement)
    .find(loop => loop.expression.getText(source) === "DESKTOP_VIEWPORTS");
  assert.ok(viewports && ts.isBlock(viewports.statement));
  const [registration] = viewports.statement.statements;
  assert.ok(registration && ts.isExpressionStatement(registration) && ts.isCallExpression(registration.expression));
  assert.equal(registration.expression.expression.getText(source), "test.describe");
  const suite = registration.expression.arguments[1];
  assert.ok(suite && ts.isArrowFunction(suite) && ts.isBlock(suite.body));
  const [configure] = suite.body.statements;
  assert.ok(configure && ts.isExpressionStatement(configure) && ts.isCallExpression(configure.expression));
  assert.equal(configure.expression.expression.getText(source), "test.describe.configure");
  const options = configure.expression.arguments[0];
  assert.ok(options && ts.isObjectLiteralExpression(options));
  const [mode] = options.properties;
  assert.ok(mode && ts.isPropertyAssignment(mode) && ts.isStringLiteral(mode.initializer));
  assert.equal(mode.name.getText(source), "mode");
  assert.equal(mode.initializer.text, "default");

  const storyPasses = suite.body.statements.filter(ts.isForOfStatement).map(loop => {
    assert.equal(loop.expression.getText(source), "CATALOGUE");
    assert.ok(ts.isBlock(loop.statement));
    return loop.statement.statements.filter(ts.isExpressionStatement).flatMap(({ expression }) => {
      if (!ts.isCallExpression(expression) || expression.expression.getText(source) !== "test") return [];
      return [expression.arguments[0]?.getText(source)];
    });
  });
  assert.deepEqual(storyPasses, [
    ['`${id} passes the state rules`'],
    ['`${id} has its recorded breaks`'],
  ]);
});

it("saves only frames at 1600 for the toggle boards and the Spreadsheets import, tags, pin and mapping states while the rules run at the desktop sizes", () => {
  const file = new URL("../../../../smoke/dashboard-states.gallery.ts", import.meta.url);
  const source = ts.createSourceFile(file.pathname, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
  const frames = source.statements.filter(ts.isExpressionStatement).map(({ expression }) => expression)
    .find((call): call is ts.CallExpression => ts.isCallExpression(call) && call.arguments[0]?.getText(source) === '"toggle frames at 1600"');
  assert.ok(frames);
  assert.equal(frames.expression.getText(source), "test.describe");
  const body = frames.arguments[1]?.getText(source) ?? "";
  assert.match(body, /const viewport = \{ width: 1600, height: 900 \};\s+test\.use\(\{ viewport \}\);/u);
  assert.match(body, /await saveStateFrame\(page, id, viewport\.width\);/u);
  assert.doesNotMatch(body, /checkRule|STATE_RULES|STATE_RULE_NAMES|knownFailures/u);
  const pattern = /CATALOGUE\.filter\(entry => \/(.+)\/u\.test\(entry\.id\)\)/u.exec(body)?.[1];
  assert.ok(pattern !== undefined);
  const ids = CATALOGUE.map(({ id }) => id);
  const framed = ids.filter(id => new RegExp(pattern, "u").test(id));
  assert.deepEqual(framed, ids.filter(id => {
    const [surface, state, member] = id.split("/");
    return surface === "shell" && state === "toggle"
      || surface === "spreadsheets" && (state === "import" || state === "detail" || state === "table" || state === "row" && (member === "tags" || member === "pin"));
  }));
  for (const id of ["shell/toggle/on", "spreadsheets/import/draft", "spreadsheets/row/tags", "spreadsheets/row/pin", "spreadsheets/detail/mapping-menu"]) assert.ok(framed.includes(id), id);
  for (const id of ["spreadsheets/row/sync", "spreadsheets/catalog/loading", "sign-in/action/cancelling"]) assert.ok(!framed.includes(id), id);
  assert.deepEqual(DESKTOP_VIEWPORTS.map(({ width }) => width), [1280, 1024]);
});
