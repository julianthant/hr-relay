import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe,it } from "vitest";

const DASHBOARD = resolve(import.meta.dirname, "../../../../src/dashboard");
const THEME = resolve(DASHBOARD, "ds/theme");
const tokens = readFileSync(resolve(THEME, "tokens.css"), "utf8");
const theme = readFileSync(resolve(THEME, "dashboard-theme.css"), "utf8");

function block(css: string, opener: string): string {
  const start = css.indexOf(opener);
  assert.ok(start >= 0, `${opener} block missing`);
  return css.slice(start, css.indexOf("\n}\n", start));
}

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((i) => {
    const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (channels[0] ?? 0) + 0.7152 * (channels[1] ?? 0) + 0.0722 * (channels[2] ?? 0);
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return ((hi ?? 0) + 0.05) / ((lo ?? 0) + 0.05);
}

function ui(css: string, opener: string): Record<string, string> {
  return Object.fromEntries(
    [...block(css, opener).matchAll(/--ui-([a-z-]+):\s*(#[0-9a-f]{6})/gu)].map((m) => [m[1] ?? "", m[2] ?? ""]),
  );
}

function named(colors: Record<string, string>, name: string): string {
  const color = colors[name];
  assert.ok(color, `ui-${name} has no value`);
  return color;
}

function tint(opener: string): number {
  const share = /--ui-tint:\s*(\d+(?:\.\d+)?)%;/u.exec(block(theme, opener))?.[1];
  assert.ok(share, `${opener} sets no --ui-tint`);
  return Number(share) / 100;
}

function paint(colors: Record<string, string>, name: string): string {
  const own = name.startsWith("ui-") ? colors[name.slice(3)] : undefined;
  if (own) return own;
  const next = new RegExp(`--${name}: var\\(--([a-z0-9-]+)\\);`, "u").exec(tokens)?.[1];
  assert.ok(next, `--${name} has no colour`);
  return paint(colors, next);
}

function fill(file: string, rule: RegExp): string {
  const name = rule.exec(readFileSync(resolve(DASHBOARD, file), "utf8"))?.[1];
  assert.ok(name, `${file} has no fill at ${String(rule)}`);
  return name;
}

function mix(hue: string, surface: string, share: number): string {
  const channels = [1, 3, 5].map((i) => {
    const front = Number.parseInt(hue.slice(i, i + 2), 16);
    const back = Number.parseInt(surface.slice(i, i + 2), 16);
    return Math.round(front * share + back * (1 - share)).toString(16).padStart(2, "0");
  });
  return `#${channels.join("")}`;
}

const LIGHT = ":root, [data-demo-theme=\"light\"]";
const DARK = "[data-demo-theme=\"dark\"] {";
const RAISED = "[data-demo-theme=\"dark\"] :is(";
const TEXT = ["primary", "secondary", "muted", "info", "positive", "warning", "danger"];
const SURFACES = ["canvas", "panel", "raised", "fill", "selected"];
const STANDS = [
  { mode: "light page", colors: ui(theme, LIGHT), tint: tint(LIGHT) },
  { mode: "dark page", colors: ui(theme, DARK), tint: tint(DARK) },
  { mode: "dark dialog or menu", colors: { ...ui(theme, DARK), ...ui(theme, RAISED) }, tint: tint(DARK) },
];

const CALENDAR_HOVER = /\.date-picker__trigger:hover \{ background: var\(--([a-z0-9-]+)\)/u;
const HOVERS = [
  {
    control: "the Assistant launcher",
    file: "surfaces/shell/assistant-launcher.css",
    rest: /\.assistant-launcher \{[^}]*background: var\(--([a-z0-9-]+)\)/u,
    hover: /\.assistant-launcher:hover \{ background: var\(--([a-z0-9-]+)\)/u,
  },
  {
    control: "plus and minus in Add workers",
    file: "surfaces/sessions/add-workers.tsx",
    rest: /border-ui-stroke bg-(ui-[a-z-]+)/u,
    hover: /const STEP_BUTTON = "[^"]* hover:bg-(ui-[a-z-]+)/u,
  },
  {
    control: "the calendar button in a date field",
    file: "ds/theme/tokens.css",
    rest: /\.ds-date-picker \{[^}]*--field: var\(--([a-z0-9-]+)\)/u,
    hover: CALENDAR_HOVER,
  },
];

describe("dashboard status palette", () => {
  it("keeps every raw colour in dashboard-theme.css", () => {
    const allowed = new Set([
      "--ds-sheet-contrast-light: #ffffff;",
      "--ds-sheet-contrast-dark: #171717;",
      "--tw-shadow: 0 0 #0000;",
    ]);
    const literals = tokens
      .split("\n")
      .filter((line) => /#[0-9a-f]{3,8}\b|\b(?:rgb|hsl|oklch|oklab)a?\(/iu.test(line))
      .map((line) => line.trim())
      .filter((line) => !allowed.has(line));
    assert.deepEqual(literals, []);
  });

  it("defines each colour name once", () => {
    const names = [...tokens.matchAll(/^\s*(--ds-[a-z0-9-]+):\s*[^;]*var\(--ui-/gmu)].map((match) => match[1] ?? "");
    assert.ok(names.length > 80, `only ${String(names.length)} colour names found`);
    assert.deepEqual(names.filter((name, index) => names.indexOf(name) !== index), []);
  });

  it.each(STANDS)("keeps text at 4.5:1 on every surface of a $mode", ({ mode, colors }) => {
    for (const name of TEXT) {
      for (const surface of SURFACES) {
        const ratio = contrast(named(colors, name), named(colors, surface));
        assert.ok(ratio >= 4.5, `${mode} ui-${name} on ${surface} is ${ratio.toFixed(2)}:1`);
      }
    }
  });

  it.each(STANDS)("keeps a tag's text at 4.5:1 on its own tint on a $mode", ({ colors, tint }) => {
    for (const name of ["info", "positive", "warning", "danger"]) {
      const hue = named(colors, name);
      const ratio = contrast(hue, mix(hue, named(colors, "panel"), tint));
      assert.ok(ratio >= 4.5, `ui-${name} on its tint is ${ratio.toFixed(2)}:1`);
    }
  });

  it.each(STANDS)("matches field edges to cards and separates keyboard focus on a $mode", ({ colors }) => {
    for (const edge of ["input", "ds-control-border", "field-border", "field-border-hover"]) {
      assert.equal(paint(colors, edge), named(colors, "stroke"), edge);
    }
    for (const surface of SURFACES) {
      const ratio = contrast(paint(colors, "ds-focus-ring"), named(colors, surface));
      assert.ok(ratio >= 3, `Focus on ui-${surface} is ${ratio.toFixed(2)}:1`);
    }
  });

  it.each(STANDS)("draws a control edge at 3:1 on a $mode", ({ colors }) => {
    for (const surface of ["canvas", "panel", "fill"]) {
      const ratio = contrast(named(colors, "stroke-control"), named(colors, surface));
      assert.ok(ratio >= 3, `ui-stroke-control on ui-${surface} is ${ratio.toFixed(2)}:1`);
    }
  });

  it.each(HOVERS)("changes the fill of $control on hover", ({ file, rest, hover }) => {
    const [resting, hovered] = [fill(file, rest), fill(file, hover)];
    for (const { mode, colors } of STANDS) {
      assert.notEqual(paint(colors, hovered), paint(colors, resting), `${mode}: ${hovered} looks like ${resting}`);
    }
  });

  it.each(STANDS)("distinguishes the calendar button while keeping the hovered date field edge quiet on a $mode", ({ colors }) => {
    const file = "ds/theme/tokens.css";
    const group = fill(file, /\.ds-date-picker \{[^}]*--field-hover: var\(--([a-z0-9-]+)\)/u);
    const edge = fill(file, /\.ds-date-picker \{[^}]*--field-border-hover: var\(--([a-z0-9-]+)\)/u);
    const trigger = fill(file, CALENDAR_HOVER);
    assert.match(tokens, /\.ds-date-picker \.date-input-group:hover[^{]*\{\s*background: var\(--field-hover\)/u);
    assert.notEqual(paint(colors, trigger), paint(colors, group));
    assert.equal(paint(colors, edge), named(colors, "stroke"));
  });

  it("makes faint text the muted step, never an alpha wash", () => {
    assert.doesNotMatch(tokens, /--ds-(?:body-)?fg-faint:\s*color-mix/u);
  });

  it.each([
    ["inactive segmented choices", tokens, /\.ds-segment\s*\{[^}]*--ds-segment-fg:\s*var\(--ds-fg-muted\);/u],
    ["workflow group headings", readFileSync(resolve(THEME, "../../surfaces/shell/permanent-shell.css"), "utf8"), /\.workflow-rail h3\s*\{[^}]*color:\s*var\(--ds-fg-muted\);/u],
  ])("uses opaque muted text for %s", (_label, css, rule) => {
    assert.match(css, rule);
  });
});
