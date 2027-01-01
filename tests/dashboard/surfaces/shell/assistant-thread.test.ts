import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { it } from "vitest";
import { AssistantText } from "../../../../src/dashboard/surfaces/shell/assistant-thread.js";

it("renders bold runs and leaves any other markup literal", () => {
  const html = renderToStaticMarkup(createElement(AssistantText, { text: "**Next:** _later_ [link](x) `code`" }));
  assert.match(html, /<strong[^>]*>Next:<\/strong> _later_ \[link\]\(x\) `code`/u);
});
