# Docs style guide

How to write and edit `README.md` and the pages under `docs/`. People and assistants follow the
same rules, and `npm run docs:check` enforces the ones a tool can check.

## Before you write

- Every page has one job, stated in the line under its title. If a change does not fit that job,
  it belongs on another page.
- A rule has one home. Link to the page that owns it instead of repeating it.
- Describe the code as it is now. Remove text about how things used to be; history lives in Git.
- A new page gets a row in the [index](README.md) in the same change.
- This is a public repository. Write no account emails, local paths, terminal handles, secrets or
  personal data, and never the real name of an HR subject. Run `npm run privacy:check`.

## Where a page goes

| Folder | Holds | Voice |
| --- | --- | --- |
| `README.md` (root) | The pitch, two diagrams and links. Keep it near 160 lines. | First person |
| `docs/product/` | What Relay does and how a feature works. | First person |
| `docs/architecture.md` | Why it is designed this way. | Third person |
| `docs/engineering/` | How code is written, checked and merged. | First person |
| `docs/guides/` | Steps for one task. | Second person |
| `docs/reference/` | Contracts the agents read before changing code. | Third person, "the operator" |

Do not move or rename a page under `docs/reference/`, or `docs/guard-inventory.json`. Tests, folder
guides and error messages point at those paths.

## Wording

- Lead with what the reader needs. Short sentences, plain words, active verbs.
- Use the project's words as the [terminology page](reference/terminology.md) defines them, and keep
  one name for one thing.
- State facts. Leave out praise, filler and words like "simply" or "just".
- Give a number only when a reader can check it in the repository.
- Write "dry run", "sign-off" and "run" the way the terminology page does.

## Structure

- One `#` title, then one or two lines that say what the page covers.
- Sentence-case headings. Do not skip a level.
- Use a numbered list for steps in order, a bullet list for parallel points and a table for
  lookups. Use prose for reasoning.
- Wrap prose at 100 characters when you write a new page. Table rows and image lines stay on one
  line. Do not rewrap a page you are only editing.
- Links are relative and point at a file or a heading that exists. Link source files by path.
- A code block names its language, for example `bash`, `json` or `ts`.

## Diagrams

- No Mermaid. A diagram is an SVG file in `docs/images/`.
- The operator approves a new diagram before it merges. Use one only where it shows structure a
  list cannot.
- Name the boxes after services, not files or folders: Dashboard, Local API, Command service, Run
  queue, Worker, Write sequencer, Run store, Live stream. Label an arrow with what travels along
  it.
- Every image has alt text that says what the diagram shows, in full sentences.
- Match the existing diagrams: a light panel, white boxes with dark text, blue for the service or
  agent the diagram is about, a dark outline for the operator, grey arrows, and green and red only
  for pass and fail.

## Checks

`npm run docs:check` runs markdownlint over `README.md` and `docs/**/*.md` with the rules in
[`.markdownlint-cli2.jsonc`](../.markdownlint-cli2.jsonc). It fails on:

- a broken relative link or heading anchor;
- an image without alt text;
- a skipped heading level, a second top-level title or a duplicate heading;
- a code block with no language, or a `mermaid` block;
- trailing spaces, repeated blank lines and bare URLs.

It then checks that named `npm run` scripts, `docs/` index rows and codebase-map paths exist. The
[guards reference](reference/guards-and-tests.md#5-guard-registration-and-removal) owns those rules.

CI runs the same command in the `docs` job on every task push and on every non-task pull request
into `development`. A pull request cannot merge while it fails.
