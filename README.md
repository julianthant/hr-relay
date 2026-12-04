# Relay

Relay automates the repetitive HR work my team at UC San Diego does every day: looking people up,
processing separations, onboarding new hires, and turning scanned forms into record updates across
several university systems.

I'm a student worker in Human Resources at UC San Diego. Much of our work is reading information in
one system and typing it into another: UCPath, Kuali, our onboarding CRM, Kronos, OnBase, I-9
Complete. I built Relay to take that work off my team's plate, and to learn how to build this kind
of software properly.

> Relay is a personal project. It is not affiliated with or endorsed by UC San Diego, and this
> repository contains no real employee data.

![The Relay dashboard with fictional data](docs/images/relay-dashboard.png)

## Contents

- [What it does](#what-it-does)
- [How it works](#how-it-works)
- [Built to be careful with real HR records](#built-to-be-careful-with-real-hr-records)
- [Architecture](#architecture)
- [How a run works, end to end](#how-a-run-works-end-to-end)
- [Features](#features): [workflows](#workflows),
  [scanned forms and review](#scanned-forms-and-review), [the Assistant](#the-assistant),
  [spreadsheets and intake](#spreadsheets-and-intake), [storage and backups](#storage-and-backups),
  [sign-in and Duo](#sign-in-and-duo), [the desktop app](#the-desktop-app)
- [How it gets built](#how-it-gets-built)
- [Where it came from](#where-it-came-from)
- [Tech stack](#tech-stack)
- [Running it](#running-it)
- [Scripts and tests](#scripts-and-tests)
- [Learn more](#learn-more)

## What it does

I start work from a dashboard on my own computer. Relay opens each system's website and does the
clicking and typing the way I would, while the dashboard shows every step as it happens.

| Workflow | What it does | Systems | Status |
| --- | --- | --- | --- |
| Person Lookup | Finds an employee by name or employee ID and reports whether they are active | UCPath, CRM | Running |
| Separations | Processes a separation request end to end: reads the request, checks timecards, files the termination, completes the request | Kuali, Kronos, UCPath | Running |
| Emergency Contact | Reads scanned emergency-contact forms, waits for my review, then updates each person's record and files the form | UCPath, OnBase | In review |
| Onboarding | Pulls a new hire's onboarding record, finds them in UCPath and starts their I-9 | CRM, UCPath, I-9 Complete | In review |
| I-9 Check | Checks a scanned I-9 packet against UCPath and looks up who signed Section 2 | UCPath, I-9 Complete | In review |
| Work-Study | Plans and files one employee's work-study pay transaction, after checking it is not already filed | UCPath | In review |
| CRM Document Download | Downloads the documents on an employee's onboarding record | CRM | Built |

"Running" means I use it for real work today. "In review" means the workflow is built and on the
dashboard, and is waiting on a full dry run against the real systems and my sign-off before it
touches real records. "Built" means the code is there and the dashboard does not offer it yet.

## How it works

```mermaid
flowchart LR
  Dashboard["Dashboard<br/>(React)"] <--> Backend["Local backend<br/>(Hono + SQLite)"]
  Backend --> Workers["Workers"]
  Workers --> Browsers["Browser sessions<br/>(Playwright)"]
  Browsers --> Systems["UCPath · Kuali · CRM · Kronos<br/>OnBase · I-9 Complete"]
```

- **Queue:** every person or document becomes a row. Several people in one request become one
  group.
- **Logs:** each run shows its steps in order: what Relay read, what it typed, what it clicked, and
  screenshots as evidence.
- **Review:** anything uncertain stops and waits for me, such as an identity that needs confirming
  or scanned text that needs checking.
- **Spreadsheets:** rosters and tracking sheets live in one library that workflows read from and
  write to.
- **Scanned forms:** PDFs are read with my own ChatGPT subscription, connected through OpenAI's
  "Sign in with ChatGPT". I approve the result before any workflow uses it.

Everything runs locally. There is no server and no outside API. Each person who signs in on a
machine gets their own database, and credentials never leave the machine or appear in logs.

## Built to be careful with real HR records

These workflows change real employment records, so being correct matters more than being fast.

- **Dry runs** walk through a workflow without submitting anything.
- **Every write is recorded before it happens.** If a submission's result is unclear, the run stops
  and waits for me.
- **A submission with an unknown outcome is never retried**, so nothing is filed twice.
- **Failures are always visible.** A system error never turns into "not found", a missing value
  never becomes a quiet default, and every failure has its own code and message.
- **Every run keeps its evidence:** what was read, what was typed, and screenshots of each system.

A website cannot share a transaction with my database, so every write goes through the same
sequence, owned by [`write-sequencer.ts`](src/backend/runtime/writes/write-sequencer.ts):

```mermaid
flowchart LR
  Prepare["Prepare the page<br/>and probe for an earlier save"] --> Dry{"Dry run?"}
  Dry -->|Yes| Preview["Preview only:<br/>no intent, no click"]
  Dry -->|No| Intent["Save the write intent<br/>and attempt to SQLite"]
  Intent --> Commit["Click submit once"]
  Commit --> Proof{"Proof of the result?"}
  Proof -->|Saved, verified| Receipt["Finish with a receipt"]
  Proof -->|Unknown or unclear| Park["Park the write<br/>and wait for me"]
  Park --> Resolve["I resolve it with evidence,<br/>never a blind retry"]
```

The [write safety reference](docs/reference/write-safety.md) has the full contract.

## Architecture

Relay is one TypeScript codebase that runs on one machine. The dashboard is a React app, the
backend is a local Hono server bound to loopback, and workers are separate processes that drive
Playwright browsers. The rule that shapes the folders: schemas and pure decisions are shared and
safe to load in the browser, and anything with an effect lives in the backend.

```mermaid
flowchart TB
  subgraph shells["Ways in"]
    tab["A browser tab on 127.0.0.1"]
    electron["electron/<br/>desktop window + Node sidecar"]
  end

  subgraph ui["src/dashboard: what I see"]
    surfaces["surfaces/<br/>Queue · Logs · Run dialog · Review<br/>Spreadsheets · Assistant · Settings"]
    client["client/<br/>typed HTTP and live stream"]
  end

  subgraph shared["Shared and browser-safe: both sides import it"]
    models["src/models<br/>Zod schemas and wire shapes"]
    rules["src/rules<br/>pure decisions"]
    kit["src/workflow-kit<br/>define and compile workflows"]
    defs["src/workflows<br/>one folder per workflow"]
  end

  subgraph backend["src/backend: everything with an effect"]
    transports["transports/<br/>HTTP routes · event stream · CLI"]
    assistant["assistant/<br/>tool-calling agent"]
    runs["runs/<br/>commands · lifecycle · queries"]
    runtime["runtime/<br/>workers · execution · browsers · writes"]
    systems["systems/<br/>one driver per website"]
    processing["processing/<br/>OCR · extraction · spreadsheets"]
    storage["storage/<br/>SQLite · credentials · backups · files"]
    app["app/<br/>wires it all together at startup"]
  end

  duo["fast-duo/<br/>Duo extension for Relay's Chromium"]
  sites["UCPath · Kuali · CRM · Kronos<br/>OnBase · I-9 Complete"]

  tab --> surfaces
  electron --> surfaces
  surfaces --> client
  client <--> transports
  transports --> runs
  transports --> assistant
  assistant --> runs
  runs --> storage
  runs -. "queued runs" .-> runtime
  runtime --> storage
  runtime --> systems
  runtime --> processing
  systems --> sites
  runtime -. "loads into its browsers" .-> duo
  duo -. "answers Duo prompts" .-> sites
  surfaces -. imports .-> shared
  runs -. imports .-> shared
```

| Path | What it owns |
| --- | --- |
| [`src/dashboard`](src/dashboard) | The React app. `surfaces/` holds each screen, `client/` is the only way it talks to the backend, `ds/` is the design system. |
| [`src/models`](src/models) | Browser-safe Zod schemas: run records, wire shapes, task contracts, failure codes, settings. |
| [`src/rules`](src/rules) | Pure decisions with no I/O: identity matching, separation dates, command parsing, write-safety proofs, the clock. |
| [`src/workflow-kit`](src/workflow-kit) | `defineWorkflow` and `compileWorkflow`, task declarations and fingerprints. |
| [`src/workflows`](src/workflows) | One folder per workflow: its definition, steps and workflow-specific tasks, all listed by hand in `registry.ts`. |
| [`src/backend/transports`](src/backend/transports) | The HTTP routes, the server-sent event stream and the CLI. |
| [`src/backend/app`](src/backend/app) | Process startup and dependency wiring; the workflow and task registries. |
| [`src/backend/runs`](src/backend/runs) | Commands, run lifecycle, start planning, read queries, projections, receipts. |
| [`src/backend/runtime`](src/backend/runtime) | Worker loop and pool, the run executor, browser sessions, gates, preflight, the write sequencer. |
| [`src/backend/systems`](src/backend/systems) | One driver, session provider and UI registry per university website. |
| [`src/backend/processing`](src/backend/processing) | OCR, extraction, normalization, roster and spreadsheet processing, provider calls. |
| [`src/backend/assistant`](src/backend/assistant) | The Assistant's turn loop, its tool plugins and its permission to act. |
| [`src/backend/storage`](src/backend/storage) | SQLite authority and migrations, credentials, artifacts, event logs, backups and restore. |
| [`electron/`](electron) | The desktop shell: one sandboxed window and the backend as a Node sidecar. |
| [`fast-duo/`](fast-duo) | The Duo authenticator extension Relay loads into the Chromium sessions it owns. |

Smaller backend folders sit beside these: `accounts/` (ChatGPT sign-in), `profiles/` (Relay
sign-in and sign-up), `workbooks/` (the spreadsheet library) and `logs/` (spans, observed data and
diagnostics).

Three rules keep the layers apart, and architecture tests enforce them:

- The dashboard imports only `src/models`, `src/rules`, `src/workflow-kit` and the browser-safe
  workflow definitions. It never loads a task implementation or a driver.
- Workflow definitions say *what* happens. Drivers in `src/backend/systems` say *how* to do it on a
  page, through a registry that labels each element as an observation, navigation, preparation or
  an external commit.
- Every boundary that stores, sends or configures something parses a strict Zod schema. Missing or
  corrupt data throws a named error instead of becoming a default.

The [architecture notes](docs/ARCHITECTURE.md) explain the reasoning, and the
[codebase map](docs/reference/codebase-structure.md) names the owner of every folder.

## How a run works, end to end

This is what happens between pressing Start and seeing the result.

```mermaid
sequenceDiagram
  autonumber
  actor Me
  participant D as Dashboard
  participant H as HTTP routes
  participant C as Command service
  participant DB as SQLite
  participant W as Worker
  participant X as Run executor
  participant B as Browser session
  participant S as University site

  Me->>D: Fill in the Run dialog and press Start
  D->>H: Send the start command through the typed client
  H->>H: Check Host and Origin, parse the schema
  H->>C: Fix who sent it and its replay identity
  C->>C: Start planner binds inputs and a settings snapshot
  C->>DB: One transaction: journal, audit, enqueue the run
  H-->>D: Accepted
  DB-->>D: The queued row arrives on the live stream
  W->>DB: Claim the next queued run, renew the claim on a heartbeat
  W->>X: Drive this claim
  loop Each node of the workflow graph
    X->>B: Lease the session (signs in with SSO and Duo if needed)
    B->>S: Read or fill the page through the driver
    S-->>B: Page state
    X->>DB: Checkpoint with evidence, timeline spans, screenshots
    DB-->>D: Timeline patch over server-sent events
  end
  opt A node that writes
    X->>DB: Save the write intent and attempt first
    X->>S: Submit once
    S-->>X: Proof of the saved result
    X->>DB: Receipt, or park the write if the proof is unclear
  end
  X->>DB: Settle the run with its outcome
  DB-->>D: Final row, results and receipts
```

| Step | Owner |
| --- | --- |
| Run dialog | [`src/dashboard/surfaces/run-start/`](src/dashboard/surfaces/run-start) |
| Request admission | [`operator-mutation-ingress.ts`](src/backend/transports/http/routes/operator-mutation-ingress.ts), [`commands.ts`](src/backend/transports/http/routes/commands.ts) |
| Command handling | [`operator-command-ingress.ts`](src/backend/runs/commands/operator-command-ingress.ts), [`command-service.ts`](src/backend/runs/commands/command-service.ts), [`command-kernel.ts`](src/backend/runs/commands/command-kernel.ts) |
| Start planning | [`runs/start/plan.ts`](src/backend/runs/start/plan.ts) |
| Run lifecycle | [`run-record-service.ts`](src/backend/runs/lifecycle/run-record-service.ts) |
| Workers | [`worker-pool.ts`](src/backend/runtime/workers/worker-pool.ts), [`worker-loop.ts`](src/backend/runtime/workers/worker-loop.ts) |
| Execution | [`run-executor.ts`](src/backend/runtime/execution/run-executor.ts), [`run-execution-walk.ts`](src/backend/runtime/execution/run-execution-walk.ts), [`run-execution-task.ts`](src/backend/runtime/execution/run-execution-task.ts) |
| Browser sessions | [`browser-session-factory.ts`](src/backend/runtime/browser/browser-session-factory.ts) |
| Writes and receipts | [`write-sequencer.ts`](src/backend/runtime/writes/write-sequencer.ts), [`evidence-receipt.ts`](src/backend/runs/provenance/evidence-receipt.ts) |
| Live updates | [`run-queue-projection.ts`](src/backend/runs/projections/run-queue-projection.ts), [`dashboard-stream.ts`](src/backend/transports/http/subscriptions/dashboard-stream.ts), [`subscription.ts`](src/dashboard/client/subscriptions/subscription.ts) |

A run is always in exactly one state, and every legal move is a table in
[`src/models/run/record.ts`](src/models/run/record.ts). The diagram shows the main path. A parked
run holds no worker; answering it puts it back in the queue, and the next claim signs in again.

```mermaid
stateDiagram-v2
  state "parked-gate" as gate
  state "parked-write" as write
  [*] --> queued
  queued --> claimed: a worker takes it
  claimed --> validating
  validating --> running
  running --> gate: needs my decision
  running --> write: a write's result is unknown
  gate --> queued: I answer
  write --> queued: I resolve it with evidence
  running --> queued: requeued, for example after a restart
  running --> terminal
  terminal --> [*]
```

A terminal run carries one outcome: `done`, `failed`, `cancelled`, `discarded`, `interrupted` or
`superseded`.

**How the dashboard stays live.** SQLite triggers log which rows changed in the same transaction
that changed them. The backend folds those changes into the day's queue and each run's timeline,
then sends snapshots and patches over one server-sent event stream. The browser ignores a patch it
already applied, and a gap in the stream ends in a fresh snapshot rather than a guess.

**What survives a restart.** A worker renews its exact claim on a schedule and stops if it loses
it. Each task that finishes leaves a checkpoint, so a requeued run continues from its evidence
instead of repeating work. A parked write keeps its fence until I resolve it.

## Features

### Workflows

A workflow is a declaration. It names its inputs, the graph of steps, the task each step calls and
the outcomes it can end in. Compiling it produces a descriptor, and that one descriptor drives both
execution and explanation, so the Logs and Explorer screens can never describe a different workflow
from the one that ran.

```mermaid
flowchart TD
  Definition["Workflow definition<br/>a workflow.ts in its own folder"] --> Descriptor["Compiled descriptor"]
  Descriptor --> Executor["Run executor"]
  Tasks["Task implementations<br/>system · processing · workflow"] --> Executor
  Descriptor --> Explorer["Explorer: steps and sources"]
  Descriptor --> Views["Run dialog, Queue and Logs labels"]
  Executor --> Driver["System driver"]
  Registry["Semantic UI registry"] --> Driver
```

Tasks come in three kinds. System tasks own browser work on one website, processing tasks own
documents and data, and workflow tasks own the decisions specific to one workflow. Each task has a
contract in `src/models` and an implementation in the backend.

Bigger workflows hand work to smaller ones. A parent delegates to child runs, which show in the
Queue as rows under it. Children are never started on their own: a parent must declare the edge.

```mermaid
flowchart LR
  EC["Emergency Contact"] --> OCR["ocr"]
  EC --> ECM["emergency-contact-member<br/>one per approved person"]
  ECM --> OnBase["onbase<br/>files the page"]
  I9["I-9 Check"] --> OCR
  I9 --> I9C["i9-check<br/>one per approved person"]
  OCR --> Page["ocr-page<br/>one per PDF page"]
  OCR --> PL["Person Lookup"]
  OCR --> I9L["i9-lookup"]
  Onboarding["Onboarding"] --> I9L
```

[`config/dashboard-workflow-sources.json`](config/dashboard-workflow-sources.json) decides which
workflows the dashboard offers. One more, Check in UCPath, is reachable only through the Assistant.
The [authoring guide](docs/guides/workflow-authoring.md) covers how to write one.

### Scanned forms and review

Emergency-contact forms and I-9 packets arrive as scanned PDFs. Relay reads them one page at a
time, and nothing it reads is used until I have approved it.

```mermaid
flowchart TD
  Upload["I attach PDFs in the Run dialog"] --> Split["ocr splits each PDF into pages"]
  Split --> Read["ocr-page reads one page<br/>with my ChatGPT account"]
  Read --> Gate{"Admission:<br/>every field has a reading<br/>or a stated absence"}
  Gate -->|Refused| Fail["The page fails with its own code"]
  Gate -->|Admitted| Identify["Look each person up<br/>Person Lookup or i9-lookup"]
  Identify --> Park["Run parks for review"]
  Park --> Review["I compare each record with its page,<br/>correct it and approve"]
  Review --> Snapshot["Approved snapshot"]
  Snapshot --> Members["One child run per approved person"]
```

- The form registry in [`src/models/ocr/`](src/models/ocr) declares three forms (oath, emergency
  contact, I-9) and the fields each one must have. The reading prompt is generated from it.
- A field the model could not read stays unreadable with its raw text. A missing mandatory field
  blocks the record until I fix it in Review.
- The ChatGPT connection is OAuth with PKCE and a loopback callback, owned by
  [`src/backend/accounts/`](src/backend/accounts). Tokens stay in the local credential store.
- Emergency Contact can also run with reading turned off, and I type the records in Review.

### The Assistant

The dashboard has an assistant panel that can answer questions about runs, people, notifications
and spreadsheets, and can propose work. It is a tool-calling agent over the same ChatGPT account.
It reads through the same query owners the dashboard uses, and it can never start anything by
itself.

```mermaid
flowchart LR
  Panel["Assistant panel"] --> Client["Typed dashboard client"]
  Client --> Route["Guarded HTTP route"]
  Route --> Loop["Tool loop<br/>src/backend/assistant/service.ts"]
  Loop -->|Read tools| Owners["Existing read owners"]
  Loop -->|Proposal tools| Reply["A plan written in the reply"]
  Reply -->|I type yes| Claim["One claimed command per row"]
  Claim --> Planner["The normal start planner"]
  Loop -->|Start a session| Session["Read-only session with Stop"]
```

- Tools come from plugins under [`src/backend/assistant/plugins/`](src/backend/assistant/plugins),
  one per area: runs, people, workflows, spreadsheets, notifications, sessions, settings and more.
- A proposal is text until I answer it with a short, explicit yes. Relay reads that yes itself; a
  model call can never count as one.
- Each row is claimed once and must still match the plan I reviewed. Relay checks that again at the
  moment the command is applied.
- Starts and reruns go through the same planner as the Run dialog, as a dry run where the workflow
  supports one. An outcome that cannot be proved is unknown and is never retried.

### Spreadsheets and intake

My team tracks work in spreadsheets, so Relay keeps them in one library instead of scattered files.

```mermaid
flowchart LR
  Files["XLSX or CSV file"] --> Library
  SharePoint["SharePoint workbook link"] -->|Sync| Library
  Library[("Spreadsheet library<br/>one master per workbook<br/>named versions")]
  Library -->|"captured version"| Run["Workflow run"]
  Run -->|"result cells, with a receipt"| Library
  Run --> Output["Results workbook or ZIP"]
  Roster["Roster file"] --> Map["Map columns to fields"]
  Map --> Validate["Validate every row"]
  Validate --> Manifest["Manifest"]
  Manifest -->|"one run per valid row"| Queue["Queue"]
```

- A run captures the exact version of a sheet it started with and checks its values against it, so
  editing a sheet during a run cannot change what the run compares.
- Writes back to a sheet are ordered, keyed patches to cells the run owns, each with a receipt.
- Each distinct workbook is stored once, as canonical JSON addressed by its hash.
- Intake turns a roster into runs: map columns to canonical fields, validate each row, then
  enqueue. A rejected row has to be corrected or excluded before anything is queued.

The owners are [`src/backend/workbooks/`](src/backend/workbooks),
[`src/rules/spreadsheets/`](src/rules/spreadsheets) and [`src/rules/intake/`](src/rules/intake).

### Storage and backups

Relay keeps everything on the machine it runs on, in the operating system's per-user application
data folder. Two people can share a machine: each person who signs up gets their own database,
their own browser profiles and their own encrypted credentials, and signing in opens only theirs.

```mermaid
flowchart TB
  subgraph machine["One machine"]
    control["Installation control<br/>registry of people"]
    subgraph personA["Person A"]
      dbA[("Database<br/>runs, commands, settings,<br/>write intents")]
      logsA[("Timeline and log databases")]
      filesA["Artifacts and browser profiles"]
      credsA["Encrypted credentials"]
    end
    subgraph personB["Person B"]
      dbB[("Their own database")]
    end
    keychain["OS keychain<br/>holds the encryption keys"]
  end
  subgraph backups["Verified backups"]
    session["In-session backup<br/>newest kept"]
    shutdown["Shutdown backups<br/>at least three kept when available"]
    upgrade["Upgrade backup"]
  end
  dbA -->|"every hour while running"| session
  dbA -->|"on quit"| shutdown
  dbA -->|"before a schema upgrade"| upgrade
  backups -->|"only if SQLite reports damage"| restore["Automatic restore at startup<br/>from the newest one"]
  keychain -. unlocks .-> credsA
```

- **SQLite, through Node's built-in driver.** Settings live in the same database as the runs they
  configure, and a run keeps the settings snapshot it started with.
- **Backups are verified, not just copied:** bytes, checksum, the person they belong to and the
  database contents are all checked.
- **Upgrades never start from nothing.** An upgrade validates the old database, takes a verified
  backup, then migrates. Startup never replaces a database it cannot read with an empty one.
- **Repair is narrow.** Startup restores the newest verified backup only when SQLite itself reports
  damage, and never one that would lose a write intent or its evidence.
- **Credentials are separate.** They are encrypted on disk with keys held in the OS keychain.
  Backups carry no key bytes, and restoring a database does not replace the credentials.

The owners are under [`src/backend/storage/`](src/backend/storage); the
[configuration and secrets reference](docs/reference/clock-config-secrets.md) has the details.

### Sign-in and Duo

There are two sign-ins. I sign in to Relay with a Relay email and password, which opens my
database. Relay signs in to the university systems as me, through single sign-on and Duo.

Duo normally means picking up a phone for every browser session, which does not work for unattended
runs. So during sign-up Relay enrolls itself as a security key on my Duo account. From then on the
backend holds the signing key and answers Duo's prompt itself.

```mermaid
sequenceDiagram
  participant W as Worker
  participant B as Relay's Chromium
  participant E as Fast Duo extension
  participant K as Backend signer
  participant U as University SSO and Duo

  W->>B: Open the system in an owned browser profile
  B->>U: Sign-in page
  W->>B: Submit my credentials, only to the proved SSO form
  U-->>B: Duo asks for the security key
  B->>E: Security key request
  E->>K: Forward the public request
  K->>K: Take the Duo lease, sign, advance the counter
  K-->>E: Signed assertion
  E-->>U: Answer the prompt
  U-->>B: Signed in
  W->>B: Reuse this session for the worker's next runs
```

- The private signing key and its counter never enter the browser. The extension only carries
  public requests and answers.
- One Duo ceremony runs at a time per credential, under a lease stored in SQLite.
- Relay stores a verifier for my Relay password, not the password.
- Enrollment and sign-in run in the full Chromium that ships with Playwright, because the headless
  shell cannot load extensions.

The owners are [`src/backend/profiles/`](src/backend/profiles),
[`src/backend/systems/browser-shared/`](src/backend/systems/browser-shared) and
[`fast-duo/`](fast-duo/README.md).

### The desktop app

The dashboard runs in a normal browser tab, and it also runs as a desktop app. The Electron shell
in [`electron/main.ts`](electron/main.ts) is deliberately thin.

```mermaid
flowchart LR
  Shell["Electron shell<br/>single instance"] -->|starts| Sidecar["Backend sidecar<br/>on Node 26"]
  Build["npm run build:backend"] --> Generation["dist/backend/<br/>one folder per build,<br/>never changed after"]
  Generation --> Sidecar
  Sidecar -->|"reports its 127.0.0.1 address"| Shell
  Shell --> Window["One sandboxed window<br/>loads the dashboard"]
  Shell -->|"on quit: stop request"| Sidecar
  Sidecar -->|"stop receipt"| Shell
```

- The backend needs Node 26, which is newer than the Node inside Electron, so it runs beside the
  shell as a separate process.
- The window is sandboxed, with context isolation on and Node integration off. It is the same
  dashboard, loaded from the local backend.
- A second launch exits at once: the shell holds a single-instance lock.
- Quitting warns me when a run is in progress. If I go ahead, the shell asks the backend to stop
  and waits for its stop receipt; an active run stops after its current step.
- Each backend build is written once to its own folder under `dist/backend`, and a running Relay
  keeps using the build it started from.
- Mac releases check GitHub for signed updates in the background on launch and daily. Relay offers
  **Restart now** or **Later** while idle. A deferred update installs when you quit the Mac app with
  no active runs and Relay can confirm a clean shutdown. Relay restores the previous app if the new
  version fails to start. If the installer is interrupted, Relay reports the version on the next
  launch. If Relay is running from a disk image or another read-only location, move it to a writable
  Applications folder first.

## How it gets built

I build Relay with a team of coding agents. I decide what gets built and I sign off on anything
that touches a real record; the agents write, review and merge the code. The rules they follow are
in [`AGENTS.md`](AGENTS.md).

```mermaid
flowchart TD
  Issue["GitHub issue<br/>one ticket, with owned paths and checks"] --> Coder["Coder agent<br/>own worktree, own task branch"]
  Coder -->|push| FastCI["Task CI: the fast plan"]
  FastCI -->|red| Coder
  FastCI -->|green at this commit| Reviewer["Reviewer agent<br/>a different model from the coder"]
  Reviewer -->|FIX, with findings| Coder
  Reviewer -->|PUSH for this exact commit| PR["Pull request into development<br/>Closes #issue"]
  PR -->|"auto-merge on required checks"| Dev["development"]
  Dev --> Full["Full run<br/>every suite, on a schedule"]
  Full -->|red| Hold["Hold on src/ changes<br/>until it is fixed"]
  Hold --> Coder
  Full -->|green| StagingPR["Pull request into staging"]
  StagingPR --> Staging["staging: I preview it"]
  Staging -->|"my go"| Release["npm run release"]
  Release --> Main["main: production, tagged"]
```

**The roles.**

- **Orchestrator.** Hands ready tickets to coders, pairs each with a reviewer and brings me the
  decisions that are mine. It writes no code.
- **Coder.** Owns one ticket in one worktree, stays inside the paths the ticket names, and pushes
  only its own `task/**` branch.
- **Reviewer.** Always a different model from the coder. It judges one exact commit against the
  ticket and answers PUSH or FIX. A new commit needs a new verdict.
- **Me.** I approve designs, live dry runs and every production release.

**The checks.** One file, [`checks.yml`](.github/workflows/checks.yml), owns the plans; the other
workflows call it.

| When | Workflow | What runs |
| --- | --- | --- |
| Push to a `task/**` branch | [`development.yml`](.github/workflows/development.yml) | The fast plan: lint, typecheck and build, privacy, unit and architecture shards, and only the integration shards the change affects |
| Pull request into `development` | [`pr.yml`](.github/workflows/pr.yml) | `PR metadata`: branch name, title, `Closes #issue`. The test result is reused from the push at the same commit |
| On a schedule, on `development` | [`full.yml`](.github/workflows/full.yml) | The full plan: every unit, architecture and integration shard, perf, smoke, native macOS proofs, CodeQL and `npm audit` |
| Pull request into `staging` | [`staging.yml`](.github/workflows/staging.yml) | The portable plan, and it passes only with a green full run of the same content |
| Pull request into `main` | [`production.yml`](.github/workflows/production.yml) | The release checks; the [release command](scripts/release/README.md) then merges, tags and restarts production |

Nothing is pushed straight to `development`, `staging` or `main`, and nobody merges by hand.
[Repository governance](docs/repository-governance.md) lists the required checks.

**The guards that keep it honest.** Agents write a lot of code quickly, so the rules that matter
are tests, not advice. They run in the architecture suite under
[`tests/architecture/`](tests/architecture).

| Guard | What it stops |
| --- | --- |
| [Size ceilings](tests/architecture/tooling/source-size-ceilings.test.ts) | A file over 800 lines, a function over 200, a class over 35 methods. One already over may not grow. |
| [Module interfaces](tests/architecture/tooling/module-interface-lock.test.ts) | Reaching into a module's private files instead of its interface file. |
| [Privacy scan](scripts/verify/privacy.ts) | Personal data, local paths, account names or secrets in anything published. Run with `npm run privacy:check`, and as its own CI job. |
| [Redaction scan](tests/architecture/logs/redaction-surface-scan.test.ts) | Sensitive values reaching logs and diagnostics. |
| [Names check](scripts/ci/names-check.ts) | Branch and pull request names that break the one-name-per-ticket scheme. |
| [Test layout](tests/architecture/test-layout.test.ts) | Tests that do not mirror the source they cover. |
| [Guard inventory](docs/guard-inventory.json) | A guard with no recorded reason. Every guard exists for a real, repeated mistake. |

## Where it came from

[`hr-automation`](https://github.com/julianthant/hr-automation) was my first version, started in
March 2026. It worked, and it taught me what the job needs. It also showed me the problems of
growing fast: parts that depended on each other in surprising ways, and failures that did not look
like failures. Relay is the rebuild, started in July 2026. It keeps what the first version learned
about each workflow and redesigns the rest. The first version still runs our workflows while Relay
takes them over one at a time.

## Tech stack

| Area | Tools |
| --- | --- |
| Language | TypeScript on Node.js 26 |
| Dashboard | React 19, Vite 8, Tailwind CSS 4 |
| Backend | Hono, SQLite (Node's built-in driver), server-sent events |
| Browser automation | Playwright |
| Desktop | Electron |
| Validation | Zod schemas shared by the dashboard and the backend |
| Testing | Vitest across more than 1,900 test files; Playwright smoke tests of the dashboard |

## Running it

Relay is built around my team's systems and needs UC San Diego accounts to do anything real, so it
is mostly here to read. It needs Node.js 26 or later. To start the dashboard locally:

```bash
npm install
npm run web:build
npm run dashboard:prod
```

Open http://127.0.0.1:3938 after the server starts. `dashboard:prod` runs under plain Node: it takes the profile's launcher lock, rebuilds the backend bundle under it in a short-lived child and serves the production bundle; a second start prints the same address instead of rebuilding.
For development in a feature checkout, run `npm run dashboard` and open http://127.0.0.1:5174.
`npm run backend` and `npm run web` start the development servers in separate terminals.
See the [Windows setup guide](docs/guides/windows.md).

## Scripts and tests

| Command | What it does |
| --- | --- |
| `npm run dashboard` | Development backend and web server together |
| `npm run backend` / `npm run web` | Either half on its own |
| `npm run dashboard:prod` | Build and serve the production bundle |
| `npm run web:build` | Build the dashboard bundle into `dist/` |
| `npm run build:backend` | Bundle the backend into `dist/backend/` |
| `npm run app` | Open the dashboard in the Electron shell |
| `npm run app:package:mac` | Build ad-hoc-signed arm64 and x64 DMGs and ZIPs in `dist/mac-package/` |
| `npm run cli` | The command-line entry, [`src/cli.ts`](src/cli.ts) |
| `npm run typecheck` / `npm run lint` | Type and lint the whole repository |
| `npm run test:unit` | Unit tests |
| `npm run test:integration` | Integration tests |
| `npm run test:architecture` | The guards above |
| `npm run test:perf` | Performance checks |
| `npm run test:smoke` | Playwright smoke tests of the dashboard |
| `npm run privacy:check` | The privacy scan |
| `npm run names:check` | The branch and title check |
| `npm run release` | The production release command; it defaults to a dry run |

Tests mirror the source tree under [`tests/`](tests): the tests for a file under `src/backend/`
live at the same path under `tests/backend/`, as `<module>.test.ts` and
`<module>.integration.test.ts`. Day to day the suites run in GitHub Actions rather than on my
laptop. The [guards and tests reference](docs/reference/guards-and-tests.md)
explains how they are selected.

## Learn more

| If you want to know | Read |
| --- | --- |
| Why it is designed this way | [Architecture](docs/ARCHITECTURE.md) |
| Where a piece of code lives | [Codebase map](docs/reference/codebase-structure.md) |
| What the project's words mean | [Terminology](docs/reference/terminology.md) |
| How workflows and tasks are declared | [Workflow model](docs/reference/workflow-model.md), [task contract](docs/reference/task-contract.md), [authoring guide](docs/guides/workflow-authoring.md) |
| How workers, sessions and Duo behave | [Execution and sessions](docs/reference/execution-and-sessions.md) |
| How a write stays safe | [Write safety](docs/reference/write-safety.md), [operator trust](docs/reference/operator-trust.md) |
| How settings, secrets and storage work | [Clock, configuration and secrets](docs/reference/clock-config-secrets.md), [stores](docs/reference/stores.md) |
| How rosters, scanned forms and review work | [Data intake and Edit Data](docs/reference/data-intake-and-edit-data.md) |
| How the dashboard talks to the backend | [Frontend and backend integration](docs/reference/frontend-backend-integration.md), [dashboard surfaces](docs/reference/dashboard-surfaces.md) |
| How tests and guards are organized | [Guards and tests](docs/reference/guards-and-tests.md) |
| How branches, checks and releases are protected | [Repository governance](docs/repository-governance.md), [release command](scripts/release/README.md) |
| The full index | [docs/README.md](docs/README.md) |

## License

[MIT](LICENSE)
