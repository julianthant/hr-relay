# Relay terminology

| Term | Meaning |
| --- | --- |
| Profile | The checkout’s runtime environment, with its own data and ports. The branch selects it. A detached copy records its branch. Production runs from a release tag on `main` in a dedicated checkout. |
| Branch profile | A development-class profile for a task or other working branch. It starts with a copy of the stopped development store and gets four registered ports. |
| Seeded | A tag on any non-production profile. The dashboard serves read-only sample data on free ports without sign-in, credentials, browser automation or workers. |
| Workspace | The installation’s local data for one operator. It opens directly, including when empty. |
| University setup | Saving UCSD credentials and enrolling a Duo security key in Settings → Account for workflows that require them. Owned by `src/backend/profiles/`. |
| Onboarding workflow | Hiring a person through CRM, UCPath and I-9, owned by `src/workflows/onboarding/`. |
| Operator | The one HR person using the dashboard. |
| Served / mock | Dashboard workflow data from the backend or fixtures. The static source policy also declares hidden and Assistant-only workflows. [Source selection](../../src/dashboard/app/workflow-sources.ts), [source policy](../../config/dashboard-workflow-sources.json). |
| Dry run | `dryRun=true`: a live read and preview of every applicable form, with no UCPath submission or Kuali finalization. Local run evidence may persist. It is different from a mock run. |
| Sign-off | The operator's explicit approval of a workflow's live dry run. Tests do not constitute sign-off. [Dashboard ready on the Mac](https://github.com/users/julianthant/projects/5) owns the release sequence. |
| Person Lookup | A read-only UCPath person search or match, with optional CRM checks. Other workflows can delegate to it. |
| Separations | One Kuali separation document processed into an employee termination across Kuali, UCPath and Kronos. Writes occur only outside dry runs. |
| OCR | PDF page reading, record grouping and identity lookup for operator review and release. It writes nothing to HR systems. |
| EC (Emergency Contact) | A PDF operation that delegates approved OCR records to EC members, each previewing or saving one person's primary UCPath contact. EC consumes OCR; it is a separate workflow. |
| Parent / delegated rows / member list | A parent delegates work to child runs. The Queue displays children as delegated rows. The member list contains approved records in source order. Children are not independent operator-started runs. |
| Settled parent | A parent whose members have all finished. An eligible member failure can still admit Retry. A finished Emergency Contact batch can also admit Retry for a failed OnBase filing when the original Save is proved and Import has not been issued. [Dashboard contract](dashboard-surfaces.md#emergency-contact-filing) |
| SharePoint Download | Sync of one SharePoint `.xlsx` or `.csv` into the Spreadsheets library, rather than a workflow. |
| Records (Spreadsheets) | Read-only workflow history organized into Pacific daily worksheets, with selection-bound counts, evidence and exports. |
| References (Spreadsheets) | The existing workbook library and its editable worksheets. |
| Spreadsheets library | The typed workbook store, with one current content revision per spreadsheet. [Backend instructions](../../src/backend/AGENTS.md#product-boundaries) own workflow-output placement. |
