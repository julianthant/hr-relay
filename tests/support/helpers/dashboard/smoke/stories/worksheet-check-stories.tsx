import { useEffect, type ReactNode } from "react";
import { InputGroup } from "../../../../../../src/dashboard/ds/ui.js";
import { CapturedRows } from "../../../../../../src/dashboard/surfaces/shell/composer-input.js";
import { worksheetCapture, type WorksheetCapture } from "../../../../../../src/dashboard/state/worksheet-capture.js";
import type { Story } from "../story-catalogue.js";
import { scene } from "./assistant-reply-parts-stories.js";

const ID = "00000000-0000-4000-8000-0000000000d1";
const LABEL = "Worksheet check · Emergency Contact";
const say = (text: string, kind: "plain" | "bold" = "plain") => ({ kind: "text", runs: [{ kind, text }] });
const people = (...items: readonly string[]) => ({ kind: "bullets", report: "worksheet-check", items: items.map(text => [{ kind: "plain", text }]) });
const person = (index: number, row: string) => `EID ${String(10_990_000 + index)} · ${row}`;
const AGAINST = "against Emergency Contact documents in OnBase.";

export const WORKSHEET_CHECK = {
  proposed: scene("A check waiting on a typed yes", [say("Check 4 people (6 rows) in worksheet New hires of workbook Roster 1 for Emergency Contact documents currently on file in OnBase?"),
    say("Reply yes to start.")], undefined, { proposal: { from: 0, state: "open" } }),
  loading: scene("A check in progress", [say("Checking the selected rows."), { kind: "session", runId: ID, label: LABEL, meta: "4 of 12 rows" }],
    { runId: ID, rowRevision: 1, label: LABEL, meta: "4 of 12 rows", state: "running", stop: null }),
  done: scene("Every result state", [say(`Checked 4 employees from 6 rows in worksheet 1 ${AGAINST}`), say("1 on file in OnBase."),
    say("1 not on file in OnBase.", "bold"), people(person(1, "worksheet 1 data row 2")), say("1 uncertain. Open each run to review it.", "bold"),
    people(person(2, "worksheet 1 data row 3")), say("1 failed to check.", "bold"), people(person(3, "worksheet 1 data row 4")),
    say("Skipped rows without a valid Employee ID: worksheet 1 data row 5.")]),
  empty: scene("A filter that matches no row", [say("No rows in that worksheet match, so there is nothing to check.")]),
  refused: scene("A workbook that changed after Send", [say("The workbook or this request changed after you pressed Send, so I checked nothing. Ask again to check the current content.")]),
  stopped: scene("A stopped check", [say(`Stopped. Checked 1 of 2 employees from 2 rows in worksheet 1 ${AGAINST}`), say("1 on file in OnBase."), say("1 unchecked.", "bold"),
    people(person(4, "worksheet 1 data row 2")), say("Stop could not be confirmed for 1 runs.")]),
  error: scene("Lookups that could not start", [say(`Checked 0 of 1 employees from 1 rows in worksheet 1 ${AGAINST}`), say("1 unchecked.", "bold"),
    people(person(5, "worksheet 1 data row 1")), say("Could not start the remaining checks.")]),
} satisfies Record<string, Story>;

function Captured({ capture, children }: { capture: WorksheetCapture; children: ReactNode }) {
  useEffect(() => {
    worksheetCapture.publish(capture);
    return () => { worksheetCapture.publish(undefined); };
  }, [capture]);
  return children;
}

function captured(title: string, capture: WorksheetCapture): Story {
  const base = scene(title, [say("Which records should I use?")], undefined, { footer: <div className="hub-composer-wrap"><InputGroup aria-label="Message composer"><CapturedRows preview={false} /></InputGroup></div> });
  return { ...base, render: () => <Captured capture={capture}>{base.render()}</Captured>, ready: "[data-worksheet-scope]" };
}

export const WORKSHEET_SCOPE = {
  selected: captured("Captured rows before Send", { key: "selected", label: "12 selected rows in Roster 1, New hires" }),
  "over-limit": captured("Too many rows to check", { key: "over-limit", label: "All 350 rows in Roster 1, New hires", refusal: "A check reads up to 200 rows. Select fewer." }),
} satisfies Record<string, Story>;
