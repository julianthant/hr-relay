import { compose, dashboardMap, discovery, discoveryMap, explanation, invalidDrafts, MAP_PAGE, planSections, rolloutSections } from "../../docs-existence.js";

export const implied = "src/implied.ts";
const closing = "Closes #2706";
const reason = "Reason: Update the import.";
const draft = [closing, implied, reason].join("\n");
const missing = "expected only Closes #2706";
const absent = "missing " + implied;
const unexplained = "missing reason for " + implied;
const prefix = "Docs unaffected: " + MAP_PAGE + " — ";

interface MarkdownCase {
  cli: "names" | "docs";
  label: string;
  body: string;
  errors: string[];
  page?: { sibling?: string; path: string; before: string; after: string };
}

function names(label: string, body: string, ...errors: string[]): MarkdownCase {
  return { cli: "names", label, body, errors };
}

function docs(label: string, body: string): MarkdownCase {
  return { cli: "docs", label, body, errors: ["Invalid Docs unaffected declaration on line"] };
}

const rollout = rolloutSections[0];

function passage(label: string, path: string, before: string, after = before): MarkdownCase {
  return { cli: "docs", label, body: "", errors: [path + " changed"], page: { path, before, after } };
}

const design = "fast-duo/DESIGN.md";
const namesakes = [
  "[DESIGN.md](../../fast-duo/DESIGN.md)",
  "[`DESIGN.md`](../../fast-duo/DESIGN.md)",
  "[**DESIGN.md**][id]\n\n[id]: ../../fast-duo/DESIGN.md",
];

function namesake(before: string, path: string, sibling: string): MarkdownCase {
  return {
    cli: "docs", label: `${path} edit with ${before}`, body: "",
    errors: path === design ? [`${MAP_PAGE}:1: ${design} changed`] : [],
    page: { path, sibling, before, after: before },
  };
}

function codeBlock(label: string, before: string, line: number): MarkdownCase {
  const path = "tests/cli.integration.test.ts";
  return { ...passage(label, path, before), errors: [`${MAP_PAGE}:${line}: ${path} changed`] };
}

export const cases: MarkdownCase[] = [
  ...namesakes.flatMap(text => [namesake(text, "DESIGN.md", design), namesake(text, design, "DESIGN.md")]),
  codeBlock("fenced tree", "## Tests\n\n```text\ntests/\n└── cli.integration.test.ts\n```", 5),
  codeBlock("tilde tree", "~~~\ncli.integration.test.ts\n~~~", 2),
  codeBlock("indented tree", "    cli.integration.test.ts", 1),
  names("bare placeholder before closing", "Use <name> here.\n" + draft),
  { cli: "docs", label: "no space before page", body: explanation.replace(": ", ":"), errors: [] },
  { cli: "docs", label: "extra space before code page", body: explanation.replace(MAP_PAGE, " `" + MAP_PAGE + "`"), errors: [] },
  { cli: "docs", label: "placeholder in reason", body: prefix + "The <name> slot stays accurate here.", errors: [] },
  docs("list continuation", "- Example\n" + explanation),
  passage("table row owner", compose, dashboardMap),
  passage("shortened path", discovery, discoveryMap),
  passage("same text under different owners", "src/a/plan.ts", planSections),
  passage("decorated heading", "src/plan.ts", rollout.base, rollout.decorated),
  passage("renamed heading", "src/plan.ts", rollout.base, rollout.renamed),
  passage("shifted heading", "src/plan.ts", rollout.base, rollout.shifted),
  passage("inserted heading", "src/plan.ts", rollout.base, rollout.inserted),
  { ...passage("corrected passage copied into history", "src/plan.ts", rollout.base, rollout.corrected), errors: [] },
  names("plain declarations", draft),
  names("false opener", "    ~~~\n" + draft),
  names("comment opener in code", "Use `<!--`.\n\n" + draft),
  names("decoded filename", draft.replace("/", "&#47;")),
  names("fenced example", "```md\n" + draft + "\n```", missing, absent),
  names("false closer", "~~~\n    ~~~\n" + draft + "\n~~~", missing, absent),
  names("ordered list fence", "1. ~~~text\n   " + implied + "\n   ~~~\n\n" + closing, absent),
  names("multiline span", "Example: `\n" + draft + "\n`", missing, absent),
  names("single span", draft.replace(implied, "`" + implied + "`"), absent),
  names("split closing", draft.replace("2706", "27`x`06"), missing),
  names("split filename", draft.replace("/", "/`x`"), absent),
  names("HTML comment", "<!--\n" + draft + "\n-->", missing, absent),
  names("pre block", "<pre>\n" + draft + "\n</pre>", missing, absent),
  names("heading", "# " + closing + "\n" + implied + "\n" + reason, missing),
  names("setext", draft + "\n---", missing, absent),
  names("quote continuation", "> Example\n" + draft, missing, absent),
  names("bullet continuation", "- Example\n" + draft, missing, absent),
  names("ordered continuation", "1. Example\n" + draft, missing, absent),
  names("reference destination", "[id]:\n" + implied + "\n\n" + closing, absent),
  names("reference title", '[id]: /url "Title\n' + draft + '\n"', missing, absent),
  names("unrelated prose", draft.replace(reason, "**Checks passed**"), unexplained),
  names("stale row", draft.replace(reason, "docs/guard-inventory.json removed stale"), unexplained),
  names("code reason", draft.replace(reason, "Reason: `not prose`"), unexplained),
  names("inline HTML reason", draft.replace(reason, "Reason: <code>hidden</code>"), unexplained),
  ...["[link]", "![image]"].flatMap(label => [
    names(label + " attributes", label + '(\n' + implied + '\n"Title\n' + closing + '\n")', missing, absent),
    names(label + " title reason", closing + "\n" + implied + "\n" + label + '(/url "Title\n' + implied + "\n" + reason + '\n")', unexplained),
  ]),
  ...invalidDrafts.map(({ label, body }) => docs(label, body)),
  docs("multiline code", "Example `\n" + explanation + "\n`"),
  docs("setext", explanation + "\n==="),
  docs("reference title", '[id]: /url "Title\n' + explanation + '\n"'),
  docs("link title", '[label](/url "Title\n' + explanation + '\n")'),
  docs("link words", prefix + '[one](/url "two three four")'),
  docs("HTML words", prefix + "<span>one two three</span>"),
  docs("code words", prefix + "one `two three`"),
  { cli: "docs", label: "visible reason", body: explanation, errors: [] },
];
