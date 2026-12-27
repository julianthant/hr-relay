import { readFileSync } from "node:fs";
import type { Page } from "playwright";
import { UCPATH_PAYPATH_UI } from "../../../../src/backend/systems/ucpath/driver/paypath-ui-registry.js";

const searchPage = readFileSync(new URL("../ui/ucpath/paypath-actions-search.html", import.meta.url), "utf8").replace("__FIXTURE__", "{}");

function onPayPathSearch<T>(render: (state: T) => void, state: T) {
  if (!location.pathname.endsWith("UC_E102_STAFF_ACAD.GBL")) return;
  document.addEventListener("click", event => {
    if (!(event.target instanceof Element) || event.target.id !== "PTS_CFG_CL_WRK_PTS_SRCH_BTN") return;
    event.stopImmediatePropagation();
    render(state);
  }, true);
}

export function routePayPathRecord<T>(page: Page, render: (state: T) => void, currentState: () => T) {
  return page.route("**/*", route => {
    if (new URL(route.request().url()).origin !== new URL(UCPATH_PAYPATH_UI.hrTasksUrl).origin) return route.abort();
    const script = `(${onPayPathSearch.toString()})(${render.toString()}, ${JSON.stringify(currentState())})`;
    const body = searchPage.replace("</body>", `<script>${script}</script></body>`);
    return route.fulfill({ contentType: "text/html", body });
  });
}

export function installCompensationRecord(state: { rate: string; transaction: string; record: string; position: string; readonlyDate: boolean; duplicateJob?: boolean; splitHeader?: boolean }) {
  document.body.innerHTML = `
      <section id="synthetic-job-header"><span id="UC_E102_PP_HDR_NAME_DISPLAY">Lee, Jordan</span>
      ${state.splitHeader ? "</section>" : ""}<p>Empl ID Empl Record</p><p>10000001 ${state.record}</p><p>Position Number: ${state.position}</p>${state.splitHeader ? "" : "</section>"}
      ${state.duplicateJob ? "<section><p>Empl ID Empl Record</p><p>10000001 1</p><p>Position Number: 40012346</p></section>" : ""}
      <a href="#position">Position Data</a><a href="#job">Job Data</a><a id="additional" href="#pay">Additional Pay Data</a>
      <p>Transaction ID: ${state.transaction}</p>
      <label>Effective Date: <input id="effective"></label>
      <label>Action: <input id="action"></label><label>Action Reason: <input></label>
      <table><tr id="trUC_E102_PP_ERN$0"><td><input id="UC_E102_PP_COMP_COMP_RATECD$0" value="UCHRLY"></td>
      <td><input id="UC_E102_PP_COMP_COMPRATE$0" value="${state.rate}"></td></tr></table>
      <label>Comments <input></label><label>Initiator's Comments <input></label>
      <button id="UC_E102_PP_WRK_SUBMIT_BTN">Save and Submit</button>`;
  const additional = document.getElementById("additional");
  const save = document.getElementById("UC_E102_PP_WRK_SUBMIT_BTN");
  if (additional === null || save === null) throw new Error("Missing synthetic PayPath controls");
  additional.addEventListener("click", () => {
    const date = document.getElementById("effective");
    if (!state.readonlyDate || !(date instanceof HTMLInputElement) || date.value === "") return;
    const readonly = document.createElement("p");
    readonly.textContent = `Effective Date: ${date.value}`;
    date.closest("label")?.replaceWith(readonly);
  });
  save.addEventListener("click", () => {
    document.body.dataset.submit = "clicked";
    document.body.innerHTML = `Transaction ID P1234567 Workflow Status Submitted Request Status Pending Approval
        Transaction: P1234567, ID: 10000001, Empl Record: ${state.record}`;
  });
}
