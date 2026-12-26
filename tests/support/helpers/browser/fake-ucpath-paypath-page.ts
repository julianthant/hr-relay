import { fakeCommitHandle, waitForFixturePageClose } from "./fake-commit-handle.js";
import type { Page } from "playwright";

const HEADER = (field: string) => `[id*="${field}"]:not([id^="win0div"]):not(input):not(select):not(label):visible`;

type FakePayPathOutcome = "record" | "already-dated" | "alert" | "no-results" | "grid" | "nothing";

type PayPathOptions = Readonly<{
  afterTab?: Record<string, string>;
  outcome?: FakePayPathOutcome; alertText?: string; name?: string; nameCount?: number; headerEmplId?: string; ambiguousPositionNumber?: boolean;
  missing?: string; revert?: string; postbackClears?: string; alertAfterFill?: string; saveButtons?: number; saveDisabled?: boolean; alertAfterSave?: string; saveStays?: boolean;
}>;

const positionBoxes = new Set(["effective-date", "position-change-reason", "position-pool", "position-number"]);

function recordField(key: string) {
  return key === "name" || key === "empl-id-display" || key.endsWith("-label") || key.endsWith("-tab") || key === "save";
}

function recordVisible(key: string, outcome: FakePayPathOutcome, options: PayPathOptions) {
  if (outcome === "alert" && options.alertAfterFill !== undefined && options.outcome === undefined) return true;
  return outcome === "record" || outcome === "already-dated" && !positionBoxes.has(key) || outcome === "alert" && key === "save";
}

function payPathState(options: PayPathOptions) {
  let outcome = options.outcome ?? "record";
  let alertText = options.alertText;
  const actions: string[] = [];
  const gotos: string[] = [];
  let searched = false, saved = false, pressed: string | undefined;
  const values: Record<string, string> = {
    "empl-record": "0", name: options.name ?? "Lee, Jordan", "empl-id-display": options.headerEmplId ?? "10000001",
    "effective-date": "07/01/2026", "position-change-reason": "", "position-pool": "", "position-number": "40012345",
    "job-data-comments": "", "initiator-comments": "",
  };
  const alertNow = (text: string) => {
    outcome = "alert";
    alertText = text;
  };
  return { options, actions, gotos, values,
    get outcome() { return outcome; }, get alertText() { return alertText; },
    get saved() { return saved; },
    press(key: string) { pressed = key; },
    settle() {
      actions.push("settle");
      if (pressed !== undefined && pressed === options.postbackClears) values[pressed] = "";
      if (pressed === "effective-date") Object.assign(values, options.afterTab);
      pressed = undefined;
    },
    fill(key: string, value: string) {
        actions.push(`fill:${key}=${value}`);
        if (key in values && options.revert !== key) values[key] = value;
        if (key !== "empl-id-input" && options.alertAfterFill !== undefined) alertNow(options.alertAfterFill);
    },
    click(key: string) {
        actions.push(`click:${key}`);
        if (key === "search") searched = true;
        if (key === "save") saved = true;
        if (key === "save" && options.alertAfterSave !== undefined) alertNow(options.alertAfterSave);
    },
    shown(key: string) {
      if (key === "busy" || key === options.missing) return false;
      if (recordField(key) || key in values) {
        return searched && recordVisible(key, outcome, options);
      }
      if (key === "alert-ok" || key === "alert-text") return searched && outcome === "alert";
      if (key === "no-results") return searched && outcome === "no-results";
      if (key === "rows") return searched && outcome === "grid";
      return true;
    },
  };
}

function payPathControls(state: ReturnType<typeof payPathState>, getPage: () => Page) {
  const { actions, values, options } = state;
  return function control(key: string) {
    const shown = () => state.shown(key);
    const self = {
      first: () => self,
      count: async () => key === "position-number" && options.ambiguousPositionNumber === true ? 2
        : key === "name" && options.nameCount !== undefined && shown() ? options.nameCount
        : key === "save" && options.saveButtons !== undefined ? options.saveButtons
          : key === "rows" ? (shown() ? 2 : 0) : shown() ? 1 : 0,
      isVisible: async () => shown(),
      isEnabled: async () => !(key === "save" && options.saveDisabled === true),
      evaluate: async () => {
        if (!shown()) throw new Error(`Timeout waiting for ${key}`);
        const box = key.replace(/-label$/u, "");
        return state.outcome === "already-dated" ? "text" : options.missing === box ? "none" : "input";
      },
      waitFor: async (wait?: { state?: string }) => {
        if (wait?.state === "detached") {
          if (!(key === "save" && state.saved && options.alertAfterSave === undefined && options.saveStays !== true)) throw new Error(`Timeout waiting for ${key} to detach`);
          return;
        }
        if (wait?.state === "hidden" ? shown() : !shown()) throw new Error(`Timeout waiting for ${key}`);
      },
      press: async (keyName: string) => {
        actions.push(`press:${key}=${keyName}`);
        state.press(key);
      },
      innerText: async () => key === "alert-text" ? state.alertText ?? "" : values[key] ?? "",
      inputValue: async () => values[key] ?? "",
      fill: async (value: string) => state.fill(key, value),
      page: getPage,
      async elementHandle() { return fakeCommitHandle(() => this.click()); },
      click: async () => state.click(key),
    };
    return self;
  };
}

const textboxes: Record<string, string> = {
  "Effective Date:": "effective-date", "Position Change Reason:": "position-change-reason",
  "Position Pool:": "position-pool", "Position Number:": "position-number",
  Comments: "job-data-comments", "Initiator's Comments": "initiator-comments",
};
const labels: Record<string, string> = { "Effective Date:": "effective-date-label", "Position Change Reason:": "position-change-reason-label" };
const tabs: Record<string, string> = { "Position Data": "position-data-tab", "Job Data": "job-data-tab", "Additional Pay Data": "additional-pay-tab" };
const frameSelectors: Record<string, string> = {
  "body > *": "body", "#UC_E102_PP_SRCH_EMPLID": "empl-id-input", "#PTS_CFG_CL_WRK_PTS_SRCH_BTN": "search", 'tr[id^="trPTS_CFG_CL_STD_RSL"]': "rows",
  [HEADER("EMPL_RCD")]: "empl-record", [HEADER("NAME_DISPLAY")]: "name", [HEADER("EMPLID")]: "empl-id-display",
  '[id="UC_E102_PP_WRK_SUBMIT_BTN"]': "save", "#WAIT_win0": "busy",
};

function payPathFrame(control: ReturnType<typeof payPathControls>) {
  return {
    getByRole: (role: string, input: { name: string }) => {
      if (role === "link" && tabs[input.name] !== undefined) return control(tabs[input.name] ?? "");
      const key = textboxes[input.name];
      if (role !== "textbox" || key === undefined) throw new Error(`Unexpected PayPath frame role ${role}:${input.name}`);
      return control(key);
    },
    locator: (selector: string) => {
      const key = frameSelectors[selector];
      if (key === undefined) throw new Error(`Unexpected PayPath frame selector ${selector}`);
      return control(key);
    },
    getByText: (text: string | RegExp, input?: { exact?: boolean }) => {
      if (input?.exact === true && typeof text === "string" && labels[text] !== undefined) return control(labels[text] ?? "");
      if (!(text instanceof RegExp) || !text.test("No matching values were found")) throw new Error("Unexpected PayPath text recipe");
      return control("no-results");
    },
  };
}

export function fakeUcpathPayPathPage(options: PayPathOptions = {}) {
  const state = payPathState(options);
  const { actions, gotos, values } = state;
  const control = payPathControls(state, () => page);
  const frame = payPathFrame(control);
  const page: Page = {
    waitForEvent: waitForFixturePageClose,
    url: () => "https://ucphrprdpub.universityofcalifornia.edu/",
    goto: async (destination: string) => {
      gotos.push(destination);
      return null;
    },
    waitForLoadState: async () => state.settle(),
    frameLocator: () => frame,
    getByRole: (role: string, input: { name: string | RegExp }) => {
      if (role === "button" && input.name === "OK") return control("alert-ok");
      if (role === "link" && input.name === "PayPath Actions") return control("actions");
      if (role === "link" && input.name instanceof RegExp && input.name.test("PayPath/Additional Pay  select to expand or collapse")) return control("category");
      throw new Error(`Unexpected PayPath page role ${role}:${String(input.name)}`);
    },
    locator: (selector: string) => {
      if (selector !== "#alertmsg, .PSALERTMSG, #ALERTMSG") throw new Error(`Unexpected PayPath page selector ${selector}`);
      return control("alert-text");
    },
  } as unknown as Page;
  return { page, actions, gotos, values };
}
