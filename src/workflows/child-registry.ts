import { registration as processEidRow } from "./process-eid-row/index.js";
import { registration as processEidResults } from "./process-eid-results/index.js";
import { registration as emergencyContactMember } from "./emergency-contact-member/index.js";
import { registration as i9Check } from "./i9-check/index.js";
import { registration as i9Lookup } from "./i9-lookup/index.js";
import { registration as ocr } from "./ocr/index.js";
import { registration as ocrPage } from "./ocr-page/index.js";
import { registration as onbase } from "./onbase/index.js";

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
