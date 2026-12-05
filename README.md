# Relay

Relay automates the repetitive HR work my team at UC San Diego does every day: looking people up,
processing separations, onboarding new hires, and turning scanned forms into record updates across
several university systems.

I'm a student worker in Human Resources at UC San Diego. Much of our work is reading information in
one system and typing it into another: UCPath, Kuali, our onboarding CRM, Kronos, OnBase, I-9
Complete. I built Relay to take that work off my team's plate, and to learn how to build this kind
of software properly. It is the rebuild of my first version,
[`hr-automation`](https://github.com/julianthant/hr-automation).

> Relay is a personal project. It is not affiliated with or endorsed by UC San Diego, and this
> repository contains no real employee data.

![The Relay dashboard with fictional data](docs/images/relay-dashboard.png)

## What it does

I start work from a dashboard on my own computer. Relay opens each system's website and does the
clicking and typing the way I would, while the dashboard shows every step as it happens.

| Workflow | What it does | Status |
| --- | --- | --- |
| Person Lookup | Finds an employee and reports whether they are active | Running |
| Separations | Processes a separation request end to end across Kuali, Kronos and UCPath | Running |
| Emergency Contact | Reads scanned forms, waits for my review, then updates each record | In review |
| Onboarding | Pulls a new hire's record, finds them in UCPath and starts their I-9 | In review |
| I-9 Check | Checks a scanned I-9 packet against UCPath | In review |
| Work-Study | Plans and files one employee's work-study pay transaction | In review |

"Running" means I use it for real work today. "In review" means it is built and waiting on a full
dry run against the real systems and my sign-off. The [workflows page](docs/product/workflows.md)
has the details.

## How it works

Relay is one TypeScript codebase that runs on one machine. There is no server and no outside API.

![The dashboard calls the backend through typed HTTP and a live stream. Inside the backend, transports hand commands to runs, runs queue work for the runtime, and the runtime drives one driver per website, which reach the university systems. Runs and the runtime write to storage. Models, rules, workflow-kit and workflows are shared, browser-safe code that both sides import.](docs/images/codebase.svg)

- **Dashboard.** A React app, in a browser tab or the Electron desktop app. It talks to the backend
  only through a typed client and one live event stream.
- **Backend.** A local Hono server bound to loopback. Commands are validated, journaled and queued
  in SQLite in one transaction.
- **Runtime.** Workers are separate processes. Each claims a queued run, drives Playwright browser
  sessions through one driver per website, and checkpoints every step with evidence.
- **Shared code.** Schemas and pure decisions are browser-safe and imported by both sides. Anything
  with an effect lives in the backend. Architecture tests enforce the boundary.

Each person who signs in on a machine gets their own database, and credentials never leave the
machine or appear in logs. [How a run works](docs/product/how-a-run-works.md) follows one run from
Start to result, and the [architecture notes](docs/architecture.md) explain the reasoning.

## Built to be careful with real HR records

These workflows change real employment records, so being correct matters more than being fast.

- **Dry runs** walk through a workflow without submitting anything.
- **Every write is recorded before it happens.** If a submission's result is unclear, the run stops
  and waits for me.
- **A submission with an unknown outcome is never retried**, so nothing is filed twice.
- **Failures are always visible.** A system error never turns into "not found", a missing value
  never becomes a quiet default, and every failure has its own code and message.
- **Every run keeps its evidence:** what was read, what was typed, and screenshots of each system.

The [write safety reference](docs/reference/write-safety.md) has the full contract.

## How it gets built

I build Relay with a team of coding agents. I decide what gets built and I sign off on anything
that touches a real record. The agents write, review and merge the code: more than 1,100 pull
requests between late October and early December 2026.

![The operator writes a ticket. A coder agent implements it in its own worktree and pushes. Task CI runs on every push, and a red run goes back to the coder. A reviewer agent on a different model judges the green commit and answers FIX or PUSH. A PUSH opens a pull request that merges itself into development. A scheduled full run covers development, the operator previews staging, and a release tags main.](docs/images/agent-loop.svg)

- **One ticket, one coder, one worktree.** A ticket names the paths its coder owns, so many tickets
  run in parallel.
- **CI on every push.** The fast plan runs lint, typecheck, the privacy scan, unit and architecture
  tests, and only the integration tests the change affects.
- **A reviewer on a different model.** It judges one exact commit and answers PUSH or FIX. A new
  commit needs a new verdict.
- **Nobody merges by hand.** A pull request merges itself when its required checks pass.
- **The rules are tests.** About 100 architecture guards cap file size, function shape, duplication
  and dead code, and keep the layers apart.

[The agent loop](docs/engineering/agent-loop.md) walks through one ticket, and
[code quality](docs/engineering/code-quality.md) lists the guards.

## Tech stack

| Area | Tools |
| --- | --- |
| Language | TypeScript on Node.js 26 |
| Dashboard | React 19, Vite 8, Tailwind CSS 4 |
| Backend | Hono, SQLite (Node's built-in driver), server-sent events |
| Browser automation | Playwright |
| Desktop | Electron |
| Validation | Zod schemas shared by the dashboard and the backend |
| Testing | Vitest across more than 2,000 test files; Playwright smoke tests of the dashboard |

## Running it

Relay is built around my team's systems and needs UC San Diego accounts to do anything real, so it
is mostly here to read. It needs Node.js 26 or later.

```bash
npm install
npm run web:build
npm run dashboard:prod
```

Open `http://127.0.0.1:3938` after the server starts.
[Running Relay locally](docs/guides/running-locally.md) has the other commands.

## Documentation

| If you want to know | Read |
| --- | --- |
| What each feature does | [Workflows](docs/product/workflows.md), [scanned forms](docs/product/scanned-forms.md), [the Assistant](docs/product/assistant.md), [spreadsheets](docs/product/spreadsheets.md), [storage](docs/product/storage.md), [sign-in and Duo](docs/product/sign-in-and-duo.md), [the desktop app](docs/product/desktop-app.md) |
| How one run moves through the code | [How a run works](docs/product/how-a-run-works.md) |
| Why it is designed this way | [Architecture](docs/architecture.md) |
| How agents build it | [The agent loop](docs/engineering/agent-loop.md), [code quality](docs/engineering/code-quality.md), [branches and checks](docs/engineering/branches-and-checks.md) |
| Everything else | [The docs index](docs/README.md) |

## License

[MIT](LICENSE)
