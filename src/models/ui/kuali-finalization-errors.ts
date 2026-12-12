import type { KualiFinalizationMismatch } from "./kuali-separation-finalization.js";

export class KualiDepartmentOptionNotOfferedError extends Error {
  readonly requested: string;
  readonly observedOptions: readonly string[];
  constructor(input: Readonly<{
    documentNumber: string;
    requested: string;
    observedOptions: readonly string[];
  }>) {
    super(
      `Kuali document ${input.documentNumber} does not offer the department option `
      + `${JSON.stringify(input.requested)}; the ${String(input.observedOptions.length)} options it did `
      + "offer are recorded on this run. Refusing to save a separation against a department the "
      + "control never carried.",
    );
    this.name = "KualiDepartmentOptionNotOfferedError";
    this.requested = input.requested;
    this.observedOptions = Object.freeze([...input.observedOptions]);
  }
}

export class KualiCommentsChangedError extends Error {
  readonly expected: string;
  readonly observed: string;
  constructor(input: Readonly<{ documentNumber: string; expected: string; observed: string }>) {
    super(
      `Kuali document ${input.documentNumber} now holds different Timekeeper/Approver comments than the `
      + "read this run composed its comments from; the staged text would overwrite an edit made in "
      + "between. Refusing to save.",
    );
    this.name = "KualiCommentsChangedError";
    this.expected = input.expected;
    this.observed = input.observed;
  }
}

export class KualiFinalizationStageNotPersistedError extends Error {
  readonly mismatches: readonly KualiFinalizationMismatch[];
  constructor(input: Readonly<{
    documentNumber: string;
    mismatches: readonly KualiFinalizationMismatch[];
  }>) {
    super(
      `Kuali document ${input.documentNumber} did not accept `
      + `${String(input.mismatches.length)} staged finalization value(s): `
      + input.mismatches
        .map((entry) => `${entry.field} reads ${JSON.stringify(entry.observed)}, staged ${JSON.stringify(entry.expected)}`)
        .join("; ")
      + ". Refusing to reach the fence on a staging the page did not take.",
    );
    this.name = "KualiFinalizationStageNotPersistedError";
    this.mismatches = Object.freeze([...input.mismatches]);
  }
}

export class KualiSaveRefusedError extends Error {
  readonly refusal: string;
  constructor(input: Readonly<{ documentNumber: string; refusal: string }>) {
    super(`Kuali refused the save on document ${input.documentNumber}: ${input.refusal}`);
    this.name = "KualiSaveRefusedError";
    this.refusal = input.refusal;
  }
}
