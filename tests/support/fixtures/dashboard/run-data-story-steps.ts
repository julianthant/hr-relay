import type { LogStep } from "../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";

const TIME = "09:10:00";

export const DATA_STEPS: readonly LogStep[] = [
  { id: "person", title: "Search for person", system: "UCPath", time: TIME, entries: [{ kind: "fields", id: "person", fields: [
    { id: "name", time: TIME, kind: "read", label: "Name", value: "Alex Morgan" },
    { id: "department", time: TIME, kind: "read", label: "Department", value: "Housing Dining Hospitality" },
  ] }] },
  { id: "termination", title: "Enter the termination", system: "UCPath", time: TIME, entries: [{ kind: "fields", id: "termination", fields: [
    { id: "date", time: TIME, kind: "fill", label: "Effective date", value: "12/04/2026", mark: "Entered by operator" },
    { id: "reason", time: TIME, kind: "read", label: "Reason", value: "Could not read", unread: true },
  ] }] },
];
