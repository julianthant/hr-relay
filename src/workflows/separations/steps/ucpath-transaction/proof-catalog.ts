import { TERMINATION_NODE } from "./nodes.js";

export const PROOF_VERDICTS = [
  { key: "no-active-job", label: "No active job in UCPath", tone: "warning", tag: true },
  { key: "concurrent-jobs", label: "Concurrent active jobs", tone: "warning", tag: true },
  { key: "name-differs", label: "Name differs from UCPath", tone: "warning", tag: true },
] as const;

export const PROOF_DETAILS = [
  {
    key: "ucpath-name",
    label: "UCPath shows",
    source: { nodeId: "job-summary", fieldPath: "displayedName" },
    display: "text",
  },
  {
    key: "template",
    label: "Template",
    source: { nodeId: "termination-type", fieldPath: "template" },
    display: "text",
  },
  {
    key: "reason-code",
    label: "Reason code",
    source: { nodeId: "termination-type", fieldPath: "reasonCode" },
    display: "text",
  },
  {
    key: "transaction-id",
    label: "Transaction",
    source: { nodeId: TERMINATION_NODE, fieldPath: "receipt.transactionId" },
    display: "text",
  },
] as const;

export const PROOF_NODE_PURPOSES = [
  {
    nodeId: "job-summary",
    purpose: "Reads the subject's whole UCPath job summary grid verbatim — every row, every status — and "
      + "classifies nothing; the disposition is a separate, pure fold.",
  },
  {
    nodeId: "name-search",
    purpose: "Searches UCPath Person Org by the document's employee name, unconditionally, so the operator "
      + "sees every person that name matches rather than only the ones a similarity threshold selected.",
  },
  {
    nodeId: "termination-type",
    purpose: "Resolves the document's termination type to the UCPath template and reason code it files under, "
      + "refusing a type nobody has mapped. Pure: it reaches no browser.",
  },
  {
    nodeId: "comparison",
    purpose: "Builds the identity evidence packet — DISCONFIRMING evidence first — and the digest that "
      + "machine verification or an operator decision binds to. Pure: it reaches no browser.",
  },
  {
    nodeId: "identity-approval",
    purpose: "Requires the typed operator resolve-gate command when the packet's EID came from a name search; "
      + "a supplied-EID packet makes this declared condition false and records no human decision.",
  },
  {
    nodeId: "approval",
    purpose: "Re-derives the evidence and produces explicit machine-verification or operator-approval "
      + "authority. It re-runs on every attempt, so moved evidence or identity origin cannot reuse an old answer.",
  },
  {
    nodeId: "pending-set",
    purpose: "Reads and freezes the exact stable-ID set of eligible pending terminations plus every protected "
      + "transaction before the sweep. The run admission authorizes this machine observation; it is not another gate.",
  },
  {
    nodeId: "clear-pending",
    purpose: "Sweeps any pending termination already sitting on the subject's record, so the filing below is "
      + "not the second one. It probes before it fences, and a dry run stops after staging.",
  },
  {
    nodeId: "file-termination",
    purpose: "Files the termination through the UCPath Smart HR wizard — the real write. It probes for a "
      + "filing that already exists, fences before the click, and a dry run stops after staging.",
  },
] as const;

export const PROOF_SCENARIOS = [
  "separations-ucpath-termination/dry-run-preview",
  "separations-ucpath-termination/already-present",
  "separations-ucpath-termination/subject-mismatch",
  "separations-ucpath-termination/committed",
  "separations-ucpath-termination/gate-approved",
  "separations-ucpath-termination/pending-sweep-committed",
  "separations-ucpath-termination/emplid-not-recognized",
  "separations-ucpath-termination/submit-refused",
  "separations-ucpath-termination/last-date-worked-not-verified",
  "separations-ucpath-termination/submit-outcome-unknown",
  "separations-ucpath-termination/unreadable-probe-is-not-absent",
  "separations-ucpath-termination/pending-sweep-nothing-to-do",
  "separations-ucpath-termination/pending-sweep-refuses-unreadable-scan",
] as const;
