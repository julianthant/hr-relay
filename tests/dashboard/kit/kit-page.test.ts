// @vitest-environment jsdom
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "vitest";
import { KitPage } from "../../../src/dashboard/kit/kit-page.js";

const SECTIONS = [
  ["status", "The eight statuses"],
  ["actions", "Actions"],
  ["display", "Display"],
  ["containers", "Containers"],
  ["tables", "Tables"],
  ["forms", "Forms"],
  ["overlays", "Overlays"],
  ["foundations", "Foundations"],
] as const;

describe("KitPage — specimen sections", () => {
  const doc = new DOMParser().parseFromString(renderToStaticMarkup(createElement(KitPage)), "text/html");

  it("lists the sections in order in the header nav and the page", () => {
    const ids = SECTIONS.map(([id]) => id);
    const nav = [...doc.querySelectorAll('nav[aria-label="Sections"] a')].map((a) => a.getAttribute("href"));
    assert.deepEqual(nav, ids.map((id) => `#${id}`));
    assert.deepEqual([...doc.querySelectorAll("main > section")].map((s) => s.id), ids);
  });

  it("anchors the progress caveat at the bottom of the display card", () => {
    const caveat = [...doc.querySelectorAll("#display span")].find(node => node.textContent?.startsWith("The last bar is indeterminate"));
    const base = caveat?.parentElement;
    assert.ok(base && base.classList.contains("mt-auto"));
    assert.ok(base === base.parentElement?.lastElementChild);
  });

  for (const [id, heading] of SECTIONS) {
    it(`${id} renders its heading and at least one specimen`, () => {
      const section = doc.getElementById(id);
      assert.ok(section, `section #${id} missing`);
      assert.equal(section.querySelector("h2")?.textContent, heading);
      assert.ok(section.children[1]?.innerHTML.trim(), `section #${id} has no specimen`);
    });
  }
});
