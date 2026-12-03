import { type DsStatus } from "../../ds/ui.js";

export const QUEUE_SAMPLE: { name: string; trace: string; status: DsStatus; age?: string }[] = [
  { name: "Alvarez, Marisol", trace: "se-140211-9f3a", status: "waiting", age: "12m" },
  { name: "oath-batch-07.pdf", trace: "ou-134455-2c1d", status: "failed", age: "3m" },
  { name: "Nguyen, Trang", trace: "ec-131002-77ab", status: "parked", age: "48m" },
  { name: "Okonkwo, Ada", trace: "ic-125518-4e90", status: "doneWarnings" },
  { name: "Bauer, Jonas", trace: "se-125001-b120", status: "running" },
  { name: "Silva, Renata", trace: "pl-124430-cc31", status: "queued" },
  { name: "Duval, Henri", trace: "ws-120911-8fa2", status: "cancelled" },
  { name: "Petrov, Iryna", trace: "on-115502-de44", status: "verifiedDone" },
];

export const SAMPLE_STEPS = [
  { label: "Kuali extraction", state: "done" as const, detail: "4.1s" },
  { label: "Identity check", state: "done" as const, detail: "2.8s" },
  { label: "UCPath transaction", state: "current" as const, detail: "running 41s" },
  { label: "Kronos search", state: "pending" as const },
  { label: "Kuali finalization", state: "pending" as const },
];
