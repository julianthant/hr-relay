// @vitest-environment jsdom
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "vitest";
import { DS_STATUS, DS_STATUS_ORDER, dsStatusAccessibleName } from "../../../src/dashboard/ds/primitives/status-model.js";
import { KitPage } from "../../../src/dashboard/kit/kit-page.js";

const SECTIONS = [
  ["status", "Run statuses"],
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

  it("lists the default Run statuses in reading order with their labels and meanings", () => {
    const section = doc.getElementById("status");
    assert.equal(section?.querySelector("h2")?.textContent, "Run statuses");
    const grid = section?.children[1];
    assert.ok(grid);
    const statuses = DS_STATUS_ORDER.filter(status => status !== "cancelling");
    assert.equal(grid.children.length, statuses.length);
    statuses.forEach((status, index) => {
      const text = grid.children[index].textContent;
      assert.ok(text?.includes(DS_STATUS[status].label));
      assert.ok(text?.includes(DS_STATUS[status].meaning));
    });
    assert.deepEqual([...grid.querySelectorAll('[role="img"]')].map(dot => dot.getAttribute("aria-label")),
      statuses.map(status => dsStatusAccessibleName(status)));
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
