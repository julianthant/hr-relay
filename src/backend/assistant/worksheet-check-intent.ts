import { normalizeCheckText } from "./check-workbook.js";

const NAMED_REQUEST = /^(?:please\s+)?check\s+(?:the\s+)?(.+?)\s+for\s+emergency\s+contact\s+(?:documents?|files?|forms?|filings?)\s*(in\s+onbase|(?:filed|uploaded)\s+by\s+relay|)\s*[.!?]?$/iu;
const FILTER = /^(.+?)\s+where\s+(.+?)\s+is\s+(.+)$/iu;
const WORKSHEET = /^(.+?)\s+worksheet\s+(\d{1,3})$/iu;
const SELECTION_TITLE = /^(?:(?:this|these|those|them|selected|filtered|matching|whole|all)\b.*|sheet|worksheet|rows?|people|employees?)$/u;
const THIS_SHEET = /\b(?:this|these|(?:the\s+)?(?:selected|filtered|matching))\s+(?:sheet|worksheet|rows?|people|employees?)\b/iu;

const DOCUMENT = /\bemergency[\s-]+contacts?\b/iu;
const OTHER_DOCUMENT = /(?<!\b(?:those|these|the|same|that|this|any)\s)\b(?:documents?|forms?|letters?|packets?)\b|\b[wi]-?\d+\b/iu;
const BY_RELAY = /\brelay\b|\bwe(?:['’]ve)?\s+(?:(?:have|already|actually|ever)\s+)*(?:uploaded|upload|filed|file|imported|import)\b/iu;
const ON_FILE = /\bon\s+file\b|\bcurrently\b|\bright\s+now\b/iu;
const IN_ONBASE = /\bin\s+onbase\b/iu;
const UPLOADED = /\b(?:uploaded|upload|filed|imported|import)\b/iu;
const ASKS_CHECK = /\b(?:check|verify|confirm)\b/iu;
const PEOPLE = /\b(?:this|these|those|them|they|their|which|who|how\s+many|everyone|anyone|sheet|worksheet|rows?|people|employees?)\b/iu;
const REPEAT = /\bcheck\b.*\bagain\b/iu;
const OTHER_SUBJECT = /\b(?:ucpath|kuali|crm|sharepoint|separations?|runs?|workflows?|notifications?|settings|logs?)\b/iu;
const NARROWED = /\bwhere\s+.+?\s+(?:is|are|equals)\s|\b(?:except|excluding|other\s+than)\b/iu;

export type CheckSource = "relay-filing" | "onbase-presence";
export type CheckFilter = Readonly<{ header: string; value: string }>;
export type ScopedCheckDetails = Readonly<{ document: "emergency-contact" | undefined; source: CheckSource | undefined }>;

export function namedCheckIntent(text: string) {
  const request = NAMED_REQUEST.exec(text.trim());
  if (request === null) return undefined;
  const filtered = FILTER.exec(request[1]), target = filtered === null ? request[1] : filtered[1];
  const numbered = WORKSHEET.exec(target), phrase = normalizeCheckText(request[2]);
  const source: CheckSource | undefined = phrase === "" ? undefined : phrase.startsWith("in") ? "onbase-presence" : "relay-filing";
  return { title: normalizeCheckText(numbered === null ? target : numbered[1]), worksheet: numbered === null ? undefined : Number(numbered[2]), source,
    filter: filtered === null ? undefined : { header: normalizeCheckText(filtered[2]), value: normalizeCheckText(filtered[3]) } };
}

export const namesSelection = (intent: NonNullable<ReturnType<typeof namedCheckIntent>>) => intent.worksheet === undefined && SELECTION_TITLE.test(intent.title);
export const refersToSheet = (text: string) => THIS_SHEET.test(text);
export const narrowsSelection = (text: string) => NARROWED.test(text);

function namedSources(text: string) {
  const relay = BY_RELAY.test(text), onFile = ON_FILE.test(text) || IN_ONBASE.test(text) && !UPLOADED.test(text);
  return { relay, onFile };
}

function requestsCheck(text: string, named: boolean, remembered: ScopedCheckDetails | undefined): boolean {
  if (OTHER_SUBJECT.test(text)) return false;
  if (remembered !== undefined && (named || REPEAT.test(text))) return true;
  return PEOPLE.test(text) && (named || ASKS_CHECK.test(text) || UPLOADED.test(text));
}

export function scopedCheckDetails(text: string, remembered?: ScopedCheckDetails): ScopedCheckDetails | undefined {
  const { relay, onFile } = namedSources(text), document = DOCUMENT.test(text);
  if (!requestsCheck(text, relay || onFile || document, remembered) && !(document && (relay || onFile))) return undefined;
  const source = relay === onFile ? undefined : relay ? "relay-filing" : "onbase-presence";
  return { document: document ? "emergency-contact" : OTHER_DOCUMENT.test(text) ? undefined : remembered?.document,
    source: relay && onFile ? undefined : source ?? remembered?.source };
}

export function scopedCheckQuestion({ document, source }: ScopedCheckDetails): string | undefined {
  if (document === undefined && source === undefined) return "Which document should I check for, and which records should I use? Relay can check Emergency Contact documents. Answer \"Emergency Contact documents filed by Relay\" or \"Emergency Contact documents currently on file\".";
  if (document === undefined) return "Which document should I check for? Relay can check Emergency Contact documents.";
  if (source === undefined) return "Do you want Emergency Contact documents filed by Relay, or the ones currently on file in OnBase? Answer \"filed by Relay\" or \"currently on file\".";
  return undefined;
}
