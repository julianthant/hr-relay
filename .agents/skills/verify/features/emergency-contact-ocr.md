# Emergency Contact (OCR)

Emergency Contact (EC) is a served workflow. It owns its OCR: there is no OCR entry in the sidebar or Run picker, and OCR runs only inside EC as its first Logs steps. OCR reads a PDF, groups records and looks up identities; the operator reviews and releases the approved records. EC then delegates each approved record to an EC member that previews that person's primary contact in UCPath, then imports that person's page to OnBase through one hidden OnBase child. There is no OnBase entry in the sidebar or Run picker.

## Sub-features

- OCR inside EC: Reading, Looking up, Verified, Needs lookup, failed-page lines; OCR Review and release; manual mode (blank predefined records).
- EC parent: one queue row, operation row with record lines in source order; EC members show Previewing/Previewed in a dry run.
- EC member steps: Review approved contact plan, Preview primary contact changes, Import to OnBase.

## How to get to it (user POV)

Before starting a live dry run, resolve `files.emergency-contact-two-page` in the main checkout's ignored `config/test-data.local.json`. The operator registers the approved excerpt there. Confirm that the entry resolves to a PDF under the main checkout's ignored `tests/data/emergency-contact/` and that the PDF has exactly two pages. If the entry is missing or fails either check, stop and ask the operator for the approved fixture. Keep the PDF name and contents private.

In Settings, confirm the operator has signed in to ChatGPT and OnBase. Open Run → Emergency Contact, choose the approved two-page PDF, confirm the plan, and start with Dry run checked.

## Driving it with playwright-cli

Upload with `playwright-cli upload <pdf>` through the launcher. Stop at the OCR review gate; the operator releases it. Do not release, approve, pick or run Test OCR for them.

## Passing dry run

Logs open with the OCR reading steps, then the OCR review gate with record lines, then Verified after release. After release: members end Previewed (never Saved) with the Save and Import to OnBase both previewed, the parent result retains the approved snapshot, and `explain run` shows no Save attempt and no Import click. Before and after the run, search OnBase Document Retrieval for each member's UCPath ID: the dry run adds no new Emergency Contact document. A settled mixed-outcome EC parent still admits Retry of each eligible failed member. UNKNOWN and a committed or unresolved Save still refuse.

## Gotchas

- Reuse existing run evidence whenever it answers the question. Use the operator-approved two-page excerpt for each new live dry run, including profiling and benchmarks. Never upload the full packet. Record data refusals as results. If no record passes and another run is needed, resolve a different operator-approved two-page excerpt through the same private entry. Use synthetic PDFs only in committed tests.
- `Test OCR` in Settings › Preflight is explicit and spends ChatGPT usage; run it only on operator say-so.
