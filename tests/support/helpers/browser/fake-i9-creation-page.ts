import { fakeCommitHandle, waitForFixturePageClose } from "./fake-commit-handle.js";
import type { Page } from "playwright";
import { I9SearchRowSchema, type I9SearchRow } from "../../../../src/models/ui/i9.js";

type CreationOptions = Readonly<{
  saveOutcome?: "route" | "ok" | "duplicate" | "error" | "unknown";
  redirectProfileId?: string;
  readOverrides?: Readonly<Record<string, string>>;
  worksiteLabel?: string;
  rows?: readonly I9SearchRow[];
  restricted?: boolean;
  disabled?: boolean;
}>;

function creationState(options: CreationOptions = {}) {
  let url = "https://wwwe.i9complete.com";
  let profileSaved = false, profileOk = false, duplicate = false, profileError = false;
  const actions: string[] = [];
  const fields = new Map(Object.entries({ "First Name (Given Name)*": "Fixture", "Last Name (Family Name)*": "Hire", "Middle Name": "",
    "U.S. Social Security Number": "", "Date of Birth": "01/14/2000", "Employee's Email Address": "hire@example.test", "Start Date*": "" }));
  const wait = (visible: boolean): Promise<void> => visible ? Promise.resolve()
    : options.saveOutcome === "unknown" ? Promise.reject(new Error("synthetic named-outcome timeout")) : new Promise(() => {});
  const worksite = options.worksiteLabel ?? "6-000412 Example Worksite";
  let selectedWorksite = worksite;
  return { actions, fields, wait, worksite, options,
    get url() { return url; },
    set url(value: string) { url = value; },
    get selectedWorksite() { return selectedWorksite; },
    get profileSaved() { return profileSaved; },
    visible(kind: string) {
      return kind === "ok" ? profileOk : kind === "duplicate" ? duplicate
        : kind === "profile-error" ? profileError : true;
    },
    goto(destination: string) {
      url = destination;
      if (/\/employee\/profile\/[1-9]\d*/u.test(new URL(url).pathname)) selectedWorksite = worksite;
      if (options.redirectProfileId !== undefined && /\/employee\/profile\/[1-9]\d*/u.test(new URL(url).pathname)) {
        url = `https://wwwe.i9complete.com/employee/profile/${options.redirectProfileId}`;
      }
      actions.push("navigate"); return null;
    },
    click(kind: string) {
        actions.push(`click:${kind}`);
        if (kind === "new-profile") {
          url = "https://wwwe.i9complete.com/employee/profile";
          for (const key of fields.keys()) fields.set(key, "");
          selectedWorksite = "";
        }
        if (kind === "option") selectedWorksite = worksite;
        if (kind === "save-profile") {
          profileSaved = true;
          const outcome = options.saveOutcome ?? "route";
          if (outcome === "route") url = "https://wwwe.i9complete.com/employee/profile/900001";
          if (outcome === "ok") profileOk = true;
          if (outcome === "duplicate") duplicate = true;
          if (outcome === "error") profileError = true;
        }
        if (kind === "ok") {
          profileOk = false;
          url = "https://wwwe.i9complete.com/employee/profile/900001";
        }
    },
  };
}

function creationControls(state: ReturnType<typeof creationState>, getPage: () => Page) {
  const { actions, fields, options, wait } = state;
  return function control(kind: string, name = "") {
    const visible = () => state.visible(kind);
    return {
      count: async () => kind === "option" && !name ? 0 : 1,
      waitFor: async () => {
        if (kind === "option" && !name) throw new Error("fixture worksite option absent");
        await wait(visible());
      },
      isVisible: async () => visible(),
      isEnabled: async () => !options.disabled,
      inputValue: async () => {
        const value = options.readOverrides?.[name] ?? fields.get(name);
        if (value === undefined) throw new Error(`unexpected fixture field ${name}`);
        return value;
      },
      innerText: async () => {
        if (kind !== "worksite") throw new Error("unexpected fixture text read");
        return state.selectedWorksite;
      },
      fill: async (value: string) => { if (!fields.has(name)) throw new Error(`unexpected fixture fill ${name}`); fields.set(name, value); actions.push(`fill:${name}`); },
      check: async () => { if (kind !== "radio") throw new Error("unexpected fixture checkbox"); actions.push("remote:section1"); },
      evaluate: async (operation: (element: { style: { display: string } }) => unknown) => operation({ style: { display: "block" } }),
      page: getPage,
      async elementHandle() { return fakeCommitHandle(() => this.click()); },
      click: async () => state.click(kind),
    };
  };
}

function creationRole(control: ReturnType<typeof creationControls>, state: ReturnType<typeof creationState>) {
  const { fields, worksite } = state;
  return (role: string, input: { name: string | RegExp }) => {
      const name = input.name;
      if (role === "textbox" && typeof name === "string" && fields.has(name)) return control("field", name);
      if (role === "listbox" && name === "Worksite *") return control("worksite");
      if (role === "option" && name instanceof RegExp) return control("option", name.test(worksite) ? worksite : "");
    return control(buttonKind(role, name));
  };
}

function buttonKind(role: string, name: string | RegExp) {
  if (role === "link" && name === "create new I9: new employee") return "new-profile";
  if (role === "button" && name === "Save & Continue") return "save-profile";
  if (role === "button" && name === "Create I-9") return "create-remote";
  if (role === "button" && name === "OK") return "ok";
  if (role === "heading" && name === "Error Summary:") return "profile-error";
  if (role === "dialog" && name === "Duplicate Employee Record") return "duplicate";
  if (role === "radio" && name === "Remote - Section 1 Only") return "radio";
  throw new Error(`unexpected creation role ${role}:${String(name)}`);
}

export function fakeI9CreationPage(options: CreationOptions = {}) {
  const state = creationState(options);
  const { worksite, actions, fields, wait } = state;
  const control = creationControls(state, () => page);
  const page: Page = {
    waitForEvent: waitForFixturePageClose,
    url: () => state.url,
    goto: async (destination: string) => state.goto(destination),
    waitForURL: async (predicate: (current: URL) => boolean) => wait(predicate(new URL(state.url))),
    locator: (selector: string) => {
      if (selector === "#ui-datepicker-div") return control("datepicker");
      throw new Error(`unexpected creation selector ${selector}`);
    },
    getByRole: creationRole(control, state),
  } as unknown as Page;
  const reads = {
    searchEmployees: async () => {
      actions.push("read:search");
      const rows = options.rows ?? (state.profileSaved ? [I9SearchRowSchema.parse({ firstName: "Fixture", lastName: "Hire", employer: "Example",
        worksite, profileId: "900001", i9Id: "", nextAction: "Complete Section 1", startDate: "", createdOn: "09/01/2026" })] : []);
      return { rows: [...rows], restricted: options.restricted ?? false };
    },
  };
  return { page, reads, actions, fields, setUrl: (value: string) => { state.url = value; } };
}
