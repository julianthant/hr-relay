# ServiceNow store

This store fills one HR inquiry for a reviewed oath PDF. Raw browser operations stay in `driver/`;
tasks use the one task-safe declaration.

## Rules

- Open only the configured HR inquiry page. Check the origin, path and query before filling it.
- Fill Subject, Description, Specifically and Category, then read all four values back.
- Prove a saved attachment by its digest, size, media type, file name and ticket number. ServiceNow
  does not know Relay's artifact ID.
- Bind the attachment only after its bytes match the reviewed PDF digest.
- Keep Submit refusing until `inquiryReceipt` can read a filed ticket and its PDF back. The live hold
  in `src/backend/runs/start/preflight-scope.ts` depends on the same reader.
- Return `unknown` from the lookup. A missing or matching ticket never permits another Submit.

## Needs a live look

- The field labels and option values on the current form.
- Whether choosing Category leaves Specifically unchanged.
- The attachment control, and whether choosing a file uploads it before Submit.
- The page after Submit and where it shows the ticket number.
- Whether the list of own tickets is complete.
- Whether the saved PDF downloads unchanged, with its original file name.
- The landing page after sign-in.

Read [Write safety](../../../../docs/reference/write-safety.md) before changing Submit.
