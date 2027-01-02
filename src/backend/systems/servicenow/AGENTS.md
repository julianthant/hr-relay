# ServiceNow store

This store fills one HR inquiry for a reviewed oath PDF. Raw browser operations stay in `driver/`;
tasks use the one task-safe declaration.

## Rules

- Open only the configured HR inquiry page. Check the origin, path and query before filling it.
- Fill Subject, Description, Specifically and Category, then read all four values back.
- Bind the attachment only after its bytes match the reviewed PDF digest.
- Before Submit, require the staged form, the reviewed bytes, exactly one file input and the exact
  file name shown after attaching. Throw `OATH_INQUIRY_UNPROVED` otherwise.
- Click Submit once under the minted mutation capability, wait for the page to leave the form and
  return `{ kind: "submitted" }`. If the page stays, throw and leave the outcome unknown. The
  contract's `unverifiableByPage` policy parks the write for a staff check.
- Never read a ticket number from the page after Submit. Staff enter it when they answer the check.
- Return `unknown` from the lookup. A missing or matching ticket never permits another Submit.
- Attach, filename and Submit selectors come from `legacy:src/systems/servicenow/selectors.ts` and
  `legacy:src/workflows/oath-upload/fill-form.ts` at HR Automation `69e4ec6714`.

## Needs a live look

- The field labels and option values on the current form.
- Whether choosing Category leaves Specifically unchanged.
- Whether the attached file name shows exactly once and the form has exactly one file input.
- Where ServiceNow lands after Submit.
- The attachment control, and whether choosing a file uploads it before Submit.
- The page after Submit and where it shows the ticket number.
- Whether the list of own tickets is complete.
- Whether the saved PDF downloads unchanged, with its original file name.
- The landing page after sign-in.

Read [Write safety](../../../../docs/reference/write-safety.md) before changing Submit.
