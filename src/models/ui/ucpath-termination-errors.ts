import type { ElementId } from "../../rules/identity/ids.js";
import { directIdentifierDisplay } from "../../rules/redaction/redaction.js";
export class UcpathEmploymentRecordMismatchError extends Error {
  constructor(approvedRecord: string, observedRecord: string) {
    super(`UCPath displayed employment record ${JSON.stringify(observedRecord)}, not the approved `
      + `${JSON.stringify(approvedRecord)}. A blank or different employment record refuses termination staging.`);
    this.name = "UcpathEmploymentRecordMismatchError";
  }
}

export class UcpathEmplIdNotRecognizedError extends Error {
  readonly emplId: string;

  constructor(input: Readonly<{ emplId: string; detail: string; cause?: unknown }>) {
    super(
      `UCPath did not resolve Empl ID ${directIdentifierDisplay(input.emplId)} on the Smart HR transaction details page: `
      + `${input.detail}. No person name was rendered, so there is no subject to bind — either the `
      + "Empl ID does not exist or the employee has no employment record eligible for termination.",
      input.cause === undefined ? undefined : { cause: input.cause },
    );
    this.name = "UcpathEmplIdNotRecognizedError";
    this.emplId = input.emplId;
  }
}

export class UcpathCommitRefusedError extends Error {
  readonly elementId: ElementId;
  readonly refusal: string;

  constructor(input: Readonly<{ elementId: ElementId; refusal: string }>) {
    super(
      `UCPath refused the commit through ${String(input.elementId)} and rendered: `
      + `${JSON.stringify(input.refusal)}`,
    );
    this.name = "UcpathCommitRefusedError";
    this.elementId = input.elementId;
    this.refusal = input.refusal;
  }
}
