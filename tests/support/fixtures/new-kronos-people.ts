export function searchForPeople(fullPage: boolean, selectedCount: number) {
  return `<!doctype html>
    <button onclick="panel.hidden = false">Employee Search</button>
    <div id="panel" hidden>
      <input id="query" aria-label="Search by Employee Name or ID">
      <button onclick="if (query.value === '10000001') results.hidden = false">Search</button>
      <div id="results" hidden>
        <p class="totals-counter">Total [1]</p>
        <p id="selected" class="totals-counter">Selected [0]</p>
        <div role="menuitemradio" aria-label="Name Example, Alex ID 10000001">
          <krn-slats-tabular-data></krn-slats-tabular-data>
          <input type="checkbox" aria-label="Select Item" onchange="goToDropdownButton.disabled=false; selected.textContent='Selected [${selectedCount}]'">
        </div>
        <button disabled id="goToDropdownButton" onclick="people.hidden = false">Go To</button>
        <button hidden role="option" id="people" onclick="${fullPage ? "location.assign('/wfd/managePeople')" : "editor.src='/managePeople'"}">People</button>
      </div>
      <button onclick="panel.hidden=true">Employee Search Close</button>
    </div>
    <iframe id="editor" width="960" height="600"></iframe>`;
}

function payRuleEditorControls(lookupMode?: "pointer-blocked" | "duplicate-ok" | "uncommitted") {
  return `<div hidden id="innerListBoxdropdownlisteditorpayRuleGrid"><button hidden class="pe-search-button" onclick="lookup.hidden=false">Search</button></div>
    <div class="modal-window-pe" id="lookup" data-confirmations="0" hidden>
      <input oninput="choice.hidden = this.value !== 'SX-8-OT-30'">
      <div class="jqx-grid"><button hidden id="choice" onclick="accept.disabled=false">SX-8-OT-30</button></div>
      <button id="accept" disabled ${lookupMode === "pointer-blocked" || lookupMode === "uncommitted" ? 'style="pointer-events: none"' : ""}
        onclick="lookup.dataset.confirmations=String(Number(lookup.dataset.confirmations)+1); ${lookupMode === "uncommitted"
          ? "code.textContent=choice.textContent+'-unexpected'" : "code.textContent=choice.textContent; lookup.hidden=true"}">OK</button>
      ${lookupMode === "duplicate-ok" ? '<button onclick="lookup.dataset.confirmations=String(Number(lookup.dataset.confirmations)+1)">OK</button>' : ""}
    </div>
    <div id="datetimeeditorpayRuleGrideffectiveDate" hidden>
      <button class="jqx-icon-calendar" onclick="calendar.hidden=false">Calendar</button>
      <input id="inputdatetimeeditorpayRuleGrideffectiveDate"
        onkeydown="if(event.key==='Enter' && this.value){ dateCell.textContent=this.value; save.disabled=false; }">
      <div hidden id="calendar" class="jqx-calendar">
        <span class="jqx-calendar-title-content" id="month">August 2026</span>
        <button class="jqx-icon-arrow-left" onclick="month.textContent='July 2026'">Earlier</button>
        <button class="jqx-calendar-cell-month jqx-calendar-cell-othermonth">1</button>
        <button class="jqx-calendar-cell-month" onclick="inputdatetimeeditorpayRuleGrideffectiveDate.value='7/1/2026'; calendar.hidden=true">1</button>
        <button class="jqx-calendar-cell-month">11</button>
      </div>
    </div>`;
}

function hydrateJulyRow() {
  return `document.querySelector(".panel-heading").addEventListener("click", () => {
        setTimeout(() => {
          code.textContent = "SX-8-OT-30";
          dateCell.textContent = "7/1/2026";
          payRuleGrid.setAttribute("aria-busy", "false");
        }, 350);
      });`;
}

export function peopleEditor(emplId: string, addRow: boolean, options: {
  originalDate?: string; changedDate?: string; earlierDate?: string; savedOriginalDate?: string;
  assignmentEnd?: string;
  hydrating?: boolean;
  lookupMode?: Parameters<typeof payRuleEditorControls>[0];
} = {}) {
  const { originalDate = "7/1/2025", changedDate, earlierDate, savedOriginalDate } = options;
  const editorIndex = earlierDate === undefined ? 1 : 2;
  return `<!doctype html>
    <style>[role=gridcell] { display: inline-block; width: 96px; min-height: 24px; border: 1px solid; }</style>
    <div class="empName" title="Example, Alex ${emplId}">Example, Alex</div>
    <input aria-label="Unrelated field">
    <input aria-label="Assignment Start Date" value="1/1/2024">
    <input aria-label="Assignment End Date" value="${options.assignmentEnd ?? "12/31/2026"}">
    <button class="panel-heading" data-target="#TimekeeperPanelPlugin" onclick="payRuleGrid.hidden=false">Timekeeper</button>
    <div hidden id="payRuleGrid" aria-busy="${options.hydrating === true}" aria-rowcount="${editorIndex + 1}">
      <span role="columnheader"></span><span role="columnheader"></span>
      <span class="renderer-grid-header" role="columnheader">Pay Rule</span><span role="columnheader">Effective Date</span>
      <div id="row0payRuleGrid"><div role="gridcell"></div><div role="gridcell"></div>
        <div role="gridcell">SX-8-CT-30</div><div role="gridcell" id="originalDate">${originalDate}</div>
      </div>
      ${earlierDate === undefined ? "" : `<div id="row1payRuleGrid"><div role="gridcell"></div><div role="gridcell"></div>
        <div role="gridcell">SX-8-OT-30</div><div role="gridcell">${earlierDate}</div></div>`}
      <div id="row${editorIndex}payRuleGrid">
        <div role="gridcell"><button class="iconBtn" title="Add Row" onclick="code.style.display='inline-block'; this.hidden=true">+</button></div>
        <div role="gridcell"></div>
        <div role="gridcell" id="code" style="display:${addRow ? "none" : "inline-block"}" onclick="innerListBoxdropdownlisteditorpayRuleGrid.hidden=false"></div>
        <div role="gridcell" id="dateCell" onclick="datetimeeditorpayRuleGrideffectiveDate.hidden=false"></div>
      </div>
    </div>
    ${payRuleEditorControls(options.lookupMode)}
    <div id="com.kronos.wfc.ngui.peopleeditor.save">
      <button id="save" disabled aria-label="Save"
        onclick="sessionStorage.saves=String(Number(sessionStorage.saves || 0)+1); sessionStorage.code=code.textContent; sessionStorage.date=dateCell.textContent; this.disabled=true">Save</button>
    </div>
    <script>
      ${changedDate === undefined ? "" : `accept.addEventListener("click", () => { originalDate.textContent = ${JSON.stringify(changedDate)}; });`}
      ${options.hydrating ? hydrateJulyRow() : ""}
      if(sessionStorage.saves) {
        ${savedOriginalDate === undefined ? "" : `originalDate.textContent = ${JSON.stringify(savedOriginalDate)};`}
        code.style.display='inline-block';
        code.textContent=sessionStorage.code;
        dateCell.textContent=sessionStorage.date;
      }
    </script>`;
}
