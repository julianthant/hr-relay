# Relay

Relay automates the repetitive HR work my team at UC San Diego does every day. It looks people up,
processes separations, onboards new hires and turns scanned forms into record updates across
several university systems.

I'm a student worker in Human Resources at UC San Diego. Much of our work is reading information in
one system and typing it into another: UCPath, Kuali, our onboarding CRM, Kronos, OnBase, I-9
Complete. I started Relay for our department, to take that work off my team's plate and to learn
how to build this kind of software properly.

[`hr-automation`](https://github.com/julianthant/hr-automation) was the first prototype. Relay is
the rebuild.

> Relay is a personal project. It is not affiliated with or endorsed by UC San Diego, and this
> repository contains no real employee data.

![The Relay dashboard with the everyday seed scenario: the Separations queue grouped by what needs me, with one finished dry run open. The run's log lists each step, when it finished and the values it read, such as the document number, the employee and the separation date. Every name and ID is made up.](docs/images/relay-dashboard.png)

*Every name and ID is made up.*

## What it does

I start work from a dashboard on my own computer. Relay opens each system's website and does the
clicking and typing the way I would, while the dashboard shows every step as it happens.

| Workflow | What it does | Status |
| --- | --- | --- |
| Person Lookup | Finds an employee and reports whether they are active | Running |
| Search Smart HR Transactions | Lists one employee's Smart HR transactions in UCPath | In review |
| Kronos Pay Rules | Checks a July 2026 overtime election and updates the matching employee's pay rule | In review |
| Process EID | Looks up missing employee IDs from a saved onboarding roster and saves a separate workbook | Built |
| Separations | Processes a separation request end to end across Kuali, Kronos and UCPath | Running |
| OnBase Import | Files reviewed Emergency Contact PDF pages without updating UCPath contacts | Development only |
| OnBase Document Lookup | Checks whether an employee has Emergency Contact documents in OnBase | In review |
| Emergency Contact | Reads scanned forms, waits for my review, then updates each record | In review |
| Onboarding | Pulls a new hire's record, finds them in UCPath and starts their I-9 | In review |
| I-9 Check | Checks a scanned I-9 packet against UCPath | In review |
| Compensation Update | Checks one employment record for a PayPath raise in development | Dry run only |
| Salary Cost Transfer | Checks payroll by employee, effective date and position | Hidden, dry runs only |
| Work-Study | Plans and files one employee's work-study pay transaction | In review |
| Oath Signature | Verifies the employee and signed oath, then records the signature date in UCPath | In review |
| Standalone OCR | Reads a PDF and keeps editable records and original pages without filing | In review |
| Oath Upload | Reads a scanned oath PDF, waits for my review, then previews the Oath Signature change for each approved signer | Dry run only |
| More to come | New workflows are on the way | Planned |

"Running" means I use it for real work today. "In review" means it is built and waiting on a full
dry run against the real systems and my sign-off. "Dry run only" means live runs are held. The
[workflows page](docs/product/workflows.md) explains how each one works.

## How it works

Relay is one TypeScript codebase that runs on one machine. There is no Relay server. A run travels
through a handful of services.

![Top rows, starting a run: I start a run in the dashboard, or I ask the Assistant. A direct start goes from the local API to the command service. A message goes to the assistant service, which uses my ChatGPT subscription. The example follows a proposed run. When I reply yes, Relay sends the confirmed proposal to the command service. The command service validates and records the command, and the run waits on the run queue. Middle row, doing the work: a worker claims the run. Reads go straight to the system driver; writes go through the write sequencer first, which allows one submit. Only the system driver touches the university systems. Bottom row, recording it: the worker saves a checkpoint and evidence for every step in the run store, the write sequencer saves its intent and receipt there, and the live stream sends each change back to the dashboard.](docs/images/run-flow.svg)

- **Starting a run.** I start a run in the dashboard, or I ask the Assistant. Both go through the
  local API, which accepts requests from this machine only. The Assistant uses my ChatGPT
  subscription. When I reply yes to a proposed run, the command service validates and records the
  command, and the run waits on the run queue. The [Assistant guide](docs/product/assistant.md)
  explains which read sessions and dry runs can start directly.
- **Doing the work.** A worker is a separate process. It claims the run and works its steps. Reads
  go straight to the system driver, which signs in through SSO and Duo in a browser Relay owns and
  then reads and fills pages. Writes go through the write sequencer first. It saves the intent,
  allows one submit and looks for proof. Only the system driver touches the university systems.
  [Fast Duo](docs/product/sign-in-and-duo.md) answers the Duo prompt, so parallel runs need no
  phone.
- **Recording it.** The worker saves a checkpoint and evidence for every step in the run store.
  The live stream sends each change back to the dashboard, so I watch the run as it happens.

Anything uncertain parks the run until I answer. That covers an identity to confirm, scanned text
to check and a write whose result is unclear.

[How a run works](docs/product/how-a-run-works.md) follows one run in detail, and the
[architecture notes](docs/architecture.md) explain the reasoning.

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

## Why it is safe to be open source

- **It runs locally.** Records, evidence and credentials stay on the machine Relay runs on. The one
  outside service is the user's own ChatGPT account, which reads scanned forms and answers the
  Assistant.
- **University workflows require a valid staff UCPath account.** The dashboard opens with no
  university credentials. For those workflows, Relay signs in as the person using it,
  through the university's own single sign-on and Duo, and can only do what that account already
  can.
- **Nothing here is private.** Everything used to build Relay is publicly available, and the
  repository holds no employee data and no credentials. A privacy scan checks every change.

## How it gets built

I build Relay with a team of coding agents. I decide what gets built and I sign off on anything
that touches a real record. The agents write, review and merge the code. Between late October and
early December 2026 they merged more than 1,100 pull requests.

![I tell the orchestrator what I want. The orchestrator opens a planner, and the planner writes the tickets on GitHub. A framework named fleet has three parts that stay in sync. Tracking is the only part that reads GitHub, about every three seconds, and it streams every project to the roadmap page. The ticket store holds tickets, stages and leases. The loop checks about once a minute, starts a coder on each ready ticket and restarts one whose lease has died. The coder writes the ticket's change and renews a 15-minute lease. It pushes and hands the round back to the loop. Task CI runs on every push, and a red run goes back to the coder. On a green commit the loop starts a reviewer agent, a different model, which judges that commit and answers FIX or PUSH. On a PUSH the loop merges development, opens a pull request that merges itself into development, and cleans up after the merge. After each merge into development, the full-suite runner runs every test file. A red run goes to the orchestrator, which files a fix ticket for each failure. A green one lets me preview staging and release to main. The release is tagged and signed, and the Electron app receives the update request.](docs/images/agent-loop.svg)

- **I say what I want.** I tell the orchestrator, which is an agent. It opens a planner, and the
  planner writes the tickets.
- **One reader of GitHub.** Tracking polls GitHub about every three seconds. The loop, the agents
  and the roadmap page all read from it.
- **A loop starts the work.** About once a minute it starts a coder agent on each ready ticket, in
  its own worktree, and restarts one whose lease has died. A ticket names the paths its coder
  owns, so many tickets run in parallel.
- **The coder writes the change.** It stays with the ticket from the first read until it pushes.
  It renews a 15-minute lease, pushes its task branch and hands the round back to the loop.
- **CI on every push.** The fast plan runs lint, typecheck, the privacy scan, unit and architecture
  tests, and only the integration tests the change affects.
- **A reviewer on a different model.** The loop starts it on a green commit. The reviewer judges that exact commit and answers PUSH or FIX. A new commit needs a new verdict unless Fleet carries the PUSH forward under the range-diff rule in `AGENTS.md`.
- **Nobody merges by hand.** A pull request merges itself when its required checks pass.
- **Every test after each merge.** The full-suite runner runs every test file on each `development`
  merge. If it is red, the orchestrator files a fix ticket for each failure.
- **Every suite before a release.** The pull request into `main` runs every suite, the native macOS
  proofs, the coverage floors, CodeQL and `npm audit`.
- **A release reaches the app.** On my go, staging goes to `main`. The release is tagged and
  signed, and the Electron app receives the update request.
- **The rules are tests.** About 100 architecture guards cap file size, function shape, duplication
  and dead code, and keep the layers apart.

I also have a ChatGPT bot review every pull request on the side. It has one job, which is the
development documentation. It checks that the pages under `docs/` still describe the code the pull
request changes.

[The agent loop](docs/engineering/agent-loop.md) walks through one ticket, and
[code quality](docs/engineering/code-quality.md) lists the guards. The skills and instructions the
agents load live in [`dot-agents`](https://github.com/julianthant/dot-agents).

The loop, the ticket store and tracking are a framework named `fleet`, in
[`agentic-loop`](https://github.com/julianthant/agentic-loop). It is the design I am building:
13 of its 20 tickets are merged and it has not run against live GitHub yet. Until it takes over,
an older script, the sweep, starts the coders.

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

Relay is built around my team's systems and needs UC San Diego accounts to do anything real, so
most people will read it instead of running it. It needs Node.js 26.14.0 or later.

I run production from a [dedicated worktree](scripts/release/README.md#move-production-to-its-own-checkout)
at a release tag on `main`.

```bash
npm install
npm run web:build
npm run dashboard:prod
```

I open production at `http://127.0.0.1:3938`. For a live dry run, I use my checkout's branch as
its profile. To [create a branch copy](scripts/profiles/README.md#branch-profiles), I stop the
development dashboard and run `npm run profile -- <branch>`. I can then run `npm run dashboard`
in that branch's worktree alongside other branches, each with its own data and ports.

For read-only sample data, I run `npm run dashboard -- --seeded` in any non-production checkout
and open the printed URL. The seeded dashboard needs no sign-in or live connection.
[Running Relay locally](docs/guides/running-locally.md) has the other commands.

## Documentation

| If you want to know | Read |
| --- | --- |
| What each feature does | [Workflows](docs/product/workflows.md), [scanned forms](docs/product/scanned-forms.md), [the Assistant](docs/product/assistant.md), [spreadsheets](docs/product/spreadsheets.md), [storage](docs/product/storage.md), [sign-in and Duo](docs/product/sign-in-and-duo.md), [the desktop app](docs/product/desktop-app.md) |
| How one run moves through the services | [How a run works](docs/product/how-a-run-works.md) |
| Why it is designed this way | [Architecture](docs/architecture.md) |
| How agents build it | [The agent loop](docs/engineering/agent-loop.md), [code quality](docs/engineering/code-quality.md), [branches and checks](docs/engineering/branches-and-checks.md) |
| Everything else | [The docs index](docs/README.md) |

## License

[MIT](LICENSE)
