import { expect, it } from "vitest";
import { markdownBlocks } from "../../../scripts/ci/markdown-tree.js";
import cases from "../../support/fixtures/ci/markdown/blocks.json" with { type: "json" };

it.each(cases)("keeps $name content out of standalone lines", ({ source, type, text }) => {
  expect(markdownBlocks(source + "\n\nCloses #3164")).toMatchObject([
    { node: { type }, text, standalone: false },
    { node: { type: "paragraph" }, text: "Closes #3164", standalone: true },
  ]);
});

it("retains GFM nodes, references and source locations", () => {
  expect(markdownBlocks("~~old~~ [page][id]\n\n[id]: /page\n\n| a | b |\n| - | - |")).toMatchObject([
    { node: { children: [{ type: "delete" }, { type: "text" }, { type: "linkReference", identifier: "id" }] }, text: "old page" },
    { node: { type: "definition", identifier: "id", url: "/page", position: { start: { line: 3 } } } },
    { node: { type: "table" } },
  ]);
});

it("keeps a fenced block inside its list item", () => {
  expect(markdownBlocks("1. ~~~\n   sample\n   ~~~")[0].node).toMatchObject({
    type: "list", children: [{ type: "listItem", children: [{ type: "code", value: "sample" }] }],
  });
});
