import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";

type Topic = Readonly<{ title: string; source: string; terms: string; detail: string }>;

export const helpTopics: readonly Topic[] = [
  { title: "Find a workflow", source: "Dashboard → Workspace rail → Workflows",
    terms: "workflow launcher catalog choose select find workflow",
    detail: "Choose a workflow in the workspace rail to see its queue and Start run control. Settings → Explorer shows workflow steps, run options and field sources." },
  { title: "Search across dates", source: "Dashboard → Workspace rail → Search",
    terms: "global search across days dates find run filter",
    detail: "Open Search in the workspace rail (or press / by default) to jump to actions, workflows, spreadsheets and retained runs across dates." },
  { title: "Queue", source: "Dashboard → Queue",
    terms: "queued pending running pause resume cancel delegated rows date filter sort status",
    detail: "Choose a workflow in the workspace rail and use Options in the Queue header to set Date, Sort by, Status or Attention first. Select a row to open its Logs. Row actions depend on the run's current state." },
  { title: "Run logs", source: "Queue → Run → Logs",
    terms: "timeline log logs steps evidence receipt debug screenshot copy download",
    detail: "Select a run in Queue to open its Logs, timeline, step details, decisions and retained evidence. Use More actions to rerun, copy or download logs, or open OCR Records when served. Missing evidence cannot establish the outcome of a write." },
  { title: "Start or rerun", source: "Dashboard → Queue → Start run or Rerun",
    terms: "start run rerun retry launch preview upload input",
    detail: "Use Start run in the Queue header (or press r by default) for fresh input, or choose Rerun from an eligible Queue row or a run's Logs More actions menu. The dialog walks through Input, options, Steps when customized, and Checks." },
  { title: "Run checks", source: "Run dialog → Checks",
    terms: "preflight checks checking check again fix ready start failed warning",
    detail: "Checks appears on the Start stage (and Steps when customizing) of the Start run or Rerun dialog. If results are unavailable, choose Check again. A fixable failure shows a button that opens the matching Settings field, and Ask Assistant opens Assistant while keeping your run. Start run stays disabled until checks finish with no failing check." },
  { title: "Unknown write", source: "Queue → Run → Logs → Decision",
    terms: "unknown write unknown submit parked save not saved transaction check again",
    detail: "If a write is parked or unknown, open its Did the write save? decision in Logs and choose Check again, Saved (which Relay verifies first and may need a transaction number), or Not saved, write it again. An unknown submit is never retried automatically." },
  { title: "Dry run", source: "Run dialog → Start → Dry run",
    terms: "dry run preview simulate mock commit submit finalization",
    detail: "When a served workflow supports dry run, turn on Dry run on the Start stage of Start run to fill and check steps without UCPath submission or Kuali finalization. Local run evidence can persist." },
  { title: "OCR Records", source: "Queue → Run → Logs → More actions → Records",
    terms: "ocr scanned pdf records split grouping review identity release",
    detail: "Records appears under More actions in a run's Logs only when that run serves OCR review and a record count. If it is listed, open it to review grouped pages and resolved identities before release. Other runs have no Records entry. OCR itself writes nothing to HR systems." },
  { title: "Notifications", source: "Dashboard → Workspace rail → Notifications",
    terms: "notification notifications inbox unread bell",
    detail: "Open Notifications (the bell icon in the workspace rail) to view All or Unread items, mark them read, clear them, or open a linked run." },
  { title: "Sessions", source: "Dashboard → Workspace rail → Sessions console",
    terms: "session sessions worker workers console active stop add workers",
    detail: "Open Sessions console (and Add workers) in the workspace rail footer to view and manage browser workers. A read-only run started by the Assistant shows its own Stop control in the chat." },
  { title: "Keyboard shortcuts", source: "Settings → Keyboard",
    terms: "keyboard shortcut shortcuts hotkey keybind open assistant command j change send shortcut",
    detail: "Open Settings → Keyboard (under Help) to search, edit or reset shortcuts including Search (/), Start run (r), Open assistant (Command-J when unclaimed) and Send shortcut. The Assistant launcher tooltip shows the assigned shortcut." },
  { title: "ChatGPT and model settings", source: "Settings → General → Assistant",
    terms: "settings general chatgpt account openai api key subscription access model effort assistant model",
    detail: "In Settings → General → Assistant, connect or disconnect your ChatGPT account and choose Assistant access (Subscription, or API key when available on this copy). Use the model picker in the Assistant composer or /model to choose the model and thinking effort." },
  { title: "Action approval", source: "Assistant composer → Approval",
    terms: "full access ask before every action approval permissions consent yes proposal stop",
    detail: "The composer defaults to Ask before every action, where proposals wait for your typed yes. Turn on Full access in Settings → General → Assistant to enable the Full access option in the composer, which lets the Assistant start supported dry runs without asking." },
  { title: "Credentials", source: "Settings → Account",
    terms: "credentials protected values account settings sign in duo timekeeper",
    detail: "Open Settings → Account for Relay sign-in details, UCPath credentials, workflow configuration (timekeeper name and initials) and Duo security keys. The Assistant cannot read or provide protected values." },
  { title: "Settings search", source: "Settings → Search",
    terms: "settings search preference field setting find",
    detail: "Use Search at the top of the Settings sidebar to jump to a setting, or choose a page under Personal, Data or Help." },
  { title: "Spreadsheets library", source: "Settings → Spreadsheets",
    terms: "spreadsheet spreadsheets workbook worksheet mapping library import download",
    detail: "Open Settings → Spreadsheets (or choose Spreadsheets in Search) to browse, search, filter and import workbooks, view sheets and edit column mappings." },
  { title: "Explorer", source: "Settings → Explorer",
    terms: "explorer workflow definition review spec options field sources",
    detail: "Open Settings → Explorer (or choose Explorer in Search) and pick a workflow to browse its run options, workflow steps, decisions and field sources." },
  { title: "Analytics", source: "Settings → Analytics",
    terms: "analytics activity report typical time breakdown",
    detail: "Open Settings → Analytics (or choose Analytics in Search) to view run results, typical run time, workflow breakdowns and Assistant usage over a 7d, 30d or 90d period, and open matching runs." },
  { title: "Stale Assistant context", source: "Dashboard → Assistant",
    terms: "ASSISTANT_CONTEXT_STALE out of date stale reload",
    detail: ERROR_CATALOG.ASSISTANT_CONTEXT_STALE.text },
  { title: "ChatGPT usage limit", source: "Settings → General → Assistant",
    terms: "ASSISTANT_USAGE_LIMIT chatgpt usage limit messages used up quota",
    detail: ERROR_CATALOG.ASSISTANT_USAGE_LIMIT.text },
  { title: "Unavailable run details", source: "Queue → Run → Logs",
    terms: "ASSISTANT_READ_UNAVAILABLE details unavailable",
    detail: ERROR_CATALOG.ASSISTANT_READ_UNAVAILABLE.text },
];

export function readinessErrorHelp(query: string): Topic | undefined {
  const topic = query.trim().toLowerCase();
  const found = Object.entries(ERROR_CATALOG).find(([code, entry]) =>
    code.startsWith("PREFLIGHT_") && entry.parameters.safeParse({}).success
    && (code.toLowerCase() === topic || entry.text.toLowerCase() === topic));
  if (found === undefined) return undefined;
  return { title: found[1].text, source: "Relay → Readiness checks", terms: "", detail: found[1].text };
}

const CODE_LABEL = /(?<![\p{L}\p{N}_])[\p{L}\p{N}]+(?:_+[\p{L}\p{N}]+)+(?![\p{L}\p{N}_])/gu;

export function codeLabels(query: string): readonly string[] {
  return [...new Set((query.match(CODE_LABEL) ?? []).map(code => code.toUpperCase()))];
}

export function codeHelp(code: string): Topic | undefined {
  return readinessErrorHelp(code) ?? helpTopics.find(topic => topic.terms.split(" ").includes(code));
}
