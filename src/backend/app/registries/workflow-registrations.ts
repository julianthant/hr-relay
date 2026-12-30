import { registration as processEidRow } from "../../../workflows/process-eid-row/index.js";
import { registration as processEidResults } from "../../../workflows/process-eid-results/index.js";
import { registration as emergencyContactMember } from "../../../workflows/emergency-contact-member/index.js";
import { registration as i9Check } from "../../../workflows/i9-check/index.js";
import { registration as i9Lookup } from "../../../workflows/i9-lookup/index.js";
import { registration as ocr } from "../../../workflows/ocr/index.js";
import { registration as ocrPage } from "../../../workflows/ocr-page/index.js";
import { registration as onbase } from "../../../workflows/onbase/index.js";
import { STANDALONE_WORKFLOWS } from "../../../workflows/registry.js";

export const CHILD_ONLY_WORKFLOWS = Object.freeze([
  processEidRow,
  processEidResults,
  emergencyContactMember,
  i9Check,
  i9Lookup,
  ocr,
  ocrPage,
  onbase,
] as const);

export const WORKFLOW_REGISTRATIONS = Object.freeze([...STANDALONE_WORKFLOWS, ...CHILD_ONLY_WORKFLOWS]);
