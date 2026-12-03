import assert from "node:assert/strict";
import { createElement as h, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "vitest";
import {
  Panel,
  PanelBase,
  PanelBody,
  PanelFooter,
  PanelHeader,
  PanelToolbar,
} from "../../../../src/dashboard/ds/primitives/primitives-panel.js";

/** The first element of the markup: tag, class list (order-free) and the remaining attributes. */
function root(node: ReactNode) {
  const markup = renderToStaticMarkup(node);
  const open = /^<([a-z0-9]+)((?:\s[^>]*)?)>/u.exec(markup);
  assert.ok(open, markup);
  const attrs = Object.fromEntries([...open[2].matchAll(/([\w-]+)="([^"]*)"/gu)].map((m) => [m[1], m[2]]));
  const { class: cls = "", ...rest } = attrs;
  return { tag: open[1], classes: cls.split(/\s+/u).filter(Boolean).sort(), attrs: rest, markup };
}

const sorted = (cls: string) => cls.split(/\s+/u).filter(Boolean).sort();

describe("Panel family markup", () => {
  it("Panel is a section card", () => {
    const { tag, classes, attrs } = root(h(Panel, null, "x"));
    assert.equal(tag, "section");
    assert.deepEqual(attrs, { "data-slot": "card" });
    assert.deepEqual(
      classes,
      sorted("flex min-h-0 min-w-0 flex-col overflow-hidden border border-[color:var(--ds-border)] bg-[var(--ds-surface-1)] rounded-[var(--ds-radius-lg)]"),
    );
  });

  it("PanelHeader is a header whose title is the heading level asked for", () => {
    const bare = root(h(PanelHeader, { title: "T" }));
    assert.equal(bare.tag, "header");
    assert.deepEqual(bare.attrs, { "data-slot": "card-header" });
    assert.deepEqual(
      bare.classes,
      sorted("flex shrink-0 items-center gap-[var(--ds-space-base)] border-b px-[var(--ds-space-cozy)] min-h-[var(--ds-h-bar)] border-[color:var(--ds-border)]"),
    );
    assert.match(bare.markup, /<span class="ds-text-title ds-leading-flush truncate font-semibold text-\[color:var\(--ds-fg\)\]">T<\/span>/u);
    for (const level of [1, 2, 3, 4, 5, 6] as const) {
      const markup = renderToStaticMarkup(h(PanelHeader, { title: "T", headingLevel: level }));
      assert.match(markup, new RegExp(`<h${level} class="ds-text-title [^"]*">T</h${level}>`, "u"));
    }
  });

  it("PanelHeader composes icon, subtitle, meta and actions", () => {
    const full = root(h(PanelHeader, { title: "T", headingLevel: 2, subtitle: "S", icon: "I", meta: "M", actions: "A" }));
    assert.ok(full.classes.includes("py-[var(--ds-space-base)]"));
    assert.match(full.markup, /<span class="shrink-0 text-\[color:var\(--ds-fg-muted\)\]">I<\/span>/u);
    assert.match(full.markup, /<span class="flex min-w-0 flex-col gap-\[var\(--ds-space-hair\)\]"><h2 class="ds-text-section ds-leading-flush truncate font-semibold text-\[color:var\(--ds-fg\)\]">T<\/h2>/u);
    assert.match(full.markup, /<span class="ds-text-meta truncate text-\[color:var\(--ds-fg-muted\)\]">S<\/span>/u);
    assert.match(full.markup, /<span class="ds-text-meta ml-auto shrink-0 text-\[color:var\(--ds-fg-muted\)\]">M<\/span>/u);
    assert.match(full.markup, /<span class="flex shrink-0 items-center gap-\[var\(--ds-space-tight\)\]">A<\/span>/u);
    const actionsOnly = renderToStaticMarkup(h(PanelHeader, { title: "T", actions: "A" }));
    assert.match(actionsOnly, /<span class="flex shrink-0 items-center gap-\[var\(--ds-space-tight\)\] ml-auto">A<\/span>/u);
  });

  it("PanelToolbar is a labelled group in either variant", () => {
    const base = root(h(PanelToolbar, { label: "Filters", children: "x" }));
    assert.equal(base.tag, "div");
    assert.deepEqual(base.attrs, { "data-slot": "card-content", role: "group", "aria-label": "Filters" });
    assert.deepEqual(
      base.classes,
      sorted("flex shrink-0 items-center gap-[var(--ds-space-tight)] overflow-x-auto border-b px-[var(--ds-space-base)] min-h-[var(--ds-h-bar)] border-[color:var(--ds-border-subtle)]"),
    );
    const body = root(h(PanelToolbar, { label: "Filters", variant: "body", children: "x" }));
    assert.deepEqual(body.attrs, base.attrs);
    assert.deepEqual(
      body.classes,
      sorted("ds-body-toolbar flex min-w-0 items-center gap-[var(--ds-space-snug)] overflow-x-auto rounded-[var(--ds-radius-md)] border border-[color:var(--ds-border)] bg-[var(--ds-surface-1)]"),
    );
  });

  it("PanelBody is the scrolling div and PanelFooter a footer", () => {
    const body = root(h(PanelBody, null, "x"));
    assert.equal(body.tag, "div");
    assert.deepEqual(body.attrs, { "data-slot": "card-content" });
    assert.deepEqual(body.classes, sorted("min-h-0 flex-1 overflow-y-auto"));
    const footer = root(h(PanelFooter, null, "x"));
    assert.equal(footer.tag, "footer");
    assert.deepEqual(footer.attrs, { "data-slot": "card-footer" });
    assert.deepEqual(
      footer.classes,
      sorted("flex shrink-0 items-center gap-[var(--ds-space-base)] border-t px-[var(--ds-space-cozy)] py-[var(--ds-space-base)] border-[color:var(--ds-border-subtle)] bg-[var(--ds-recess-bg)]"),
    );
  });

  it("composes header, toolbar, body and footer in order inside the section", () => {
    const markup = renderToStaticMarkup(
      h(Panel, null, h(PanelHeader, { title: "T", headingLevel: 2 }), h(PanelToolbar, { label: "F", children: "t" }), h(PanelBody, null, "b"), h(PanelFooter, null, "f")),
    );
    const order = ["<section", "<header", "<h2", 'role="group"', ">b</div>", "<footer", "</section>"].map((s) => markup.indexOf(s));
    assert.ok(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1])), markup);
  });
});

describe("Panel card variant markup", () => {
  const base = "relative flex min-w-0 flex-col gap-0 border bg-[var(--ds-surface-1)] p-0 shadow-none rounded-[var(--ds-radius-lg)] ds-motion";

  it("The card variant is a div with default tone", () => {
    const { tag, classes, attrs } = root(h(Panel, { variant: "card" }, "x"));
    assert.equal(tag, "div");
    assert.deepEqual(attrs, { "data-slot": "card" });
    assert.deepEqual(classes, sorted(`card card--default ${base} border-[color:var(--ds-border)]`));
  });

  it("Card variant tone, interactive and selected change the class list", () => {
    const rail = "border-l-[length:var(--ds-border-w-rail)]";
    assert.deepEqual(
      root(h(Panel, { variant: "card", tone: "attention" }, "x")).classes,
      sorted(`card card--default ${base} border-[color:var(--ds-border)] ${rail} border-l-[color:var(--ds-status-waiting-mark)]`),
    );
    assert.deepEqual(
      root(h(Panel, { variant: "card", tone: "danger" }, "x")).classes,
      sorted(`card card--default ${base} border-[color:var(--ds-border)] ${rail} border-l-[color:var(--ds-status-failed-fg)]`),
    );
    assert.deepEqual(
      root(h(Panel, { variant: "card", interactive: true }, "x")).classes,
      sorted(`card card--default ${base} border-[color:var(--ds-border)] cursor-pointer hover:border-[color:var(--ds-border-strong)] hover:bg-[var(--ds-surface-2)]`),
    );
    assert.deepEqual(
      root(h(Panel, { variant: "card", selected: true }, "x")).classes,
      sorted(`card card--default ${base.replace(" bg-[var(--ds-surface-1)]", "")} border-[color:var(--ds-border-loud)] bg-[var(--ds-surface-selected)]`),
    );
  });

  it("Card variants and PanelBase keep their elements and classes", () => {
    const header = root(h(PanelHeader, { variant: "card", children: "x" }));
    assert.equal(header.tag, "div");
    assert.deepEqual(header.attrs, { "data-slot": "card-header" });
    assert.deepEqual(header.classes, sorted("flex flex-row items-center gap-[var(--ds-space-base)] px-[var(--ds-space-cozy)] pt-[var(--ds-space-base)]"));

    const body = root(h(PanelBody, { variant: "card", children: "x" }));
    assert.equal(body.tag, "div");
    assert.deepEqual(body.attrs, { "data-slot": "card-content" });
    assert.deepEqual(body.classes, sorted("block min-w-0 flex-none gap-0 px-[var(--ds-space-cozy)] py-[var(--ds-space-base)]"));
    assert.ok(root(h(PanelBody, { variant: "card", grow: true, children: "x" })).classes.includes("grow"));

    const cardBase = root(h(PanelBase, null, "x"));
    assert.equal(cardBase.tag, "div");
    assert.deepEqual(cardBase.attrs, {});
    assert.deepEqual(cardBase.classes, sorted("mt-auto flex min-w-0 flex-col"));

    const footer = root(h(PanelFooter, { variant: "card", children: "x" }));
    assert.equal(footer.tag, "div");
    assert.deepEqual(footer.attrs, { "data-slot": "card-footer" });
    assert.deepEqual(
      footer.classes,
      sorted("flex items-center gap-[var(--ds-space-tight)] border-t px-[var(--ds-space-cozy)] py-[var(--ds-space-snug)] border-[color:var(--ds-border-subtle)]"),
    );
  });

  it("composes header, body, base and footer inside the card", () => {
    const markup = renderToStaticMarkup(
      h(Panel, { variant: "card" },
        h(PanelHeader, { variant: "card", children: "h" }),
        h(PanelBody, { variant: "card", children: "b" }),
        h(PanelBase, null, "base"),
        h(PanelFooter, { variant: "card", children: "f" }),
      ),
    );
    const order = ['data-slot="card"', 'data-slot="card-header"', 'data-slot="card-content"', "mt-auto", 'data-slot="card-footer"'].map((s) => markup.indexOf(s));
    assert.ok(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1])), markup);
  });
});
