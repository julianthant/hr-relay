export function processEidPageHtml(mode: "found" | "pending" | "not-found" | "grid" | "multiple" | "wrong" | "conflicting") {
  const transaction = mode === "wrong" ? "T009000002" : "T009000001";
  const detail = `<span id="UC_SS_TRANSACT_UC_TRANSACT_ID">${transaction}</span><span id="UC_SS_TRANSACT_APPR_STATUS">Approved</span>
    <a id="NAME$0">Jordan Sampleworker</a>${mode === "multiple" ? '<a id="NAME$1">Another Person</a>' : ""}
    <div>Transaction: ${transaction}, ID: ${mode === "pending" ? "NEW" : "10000001"}, Effdt: 2026-09-28, Unit: SDCMP</div>
    ${mode === "conflicting" ? "<p>No matching values were found</p>" : ""}`;
  const settled = mode === "not-found" ? "<p>No matching values were found</p>" : mode === "grid"
    ? '<table><tr id="trPTS_CFG_CL_STD_RSL0"><td>T009000001</td></tr></table>' : detail;
  return `<!doctype html><html><body><input id="UC_SS_TBH_DVW_UC_TRANSACT_ID"><button id="PTS_CFG_CL_WRK_PTS_SRCH_BTN">Search</button><script>
    document.querySelector("button").onclick = () => {
      if (document.querySelector("input").value !== "T009000001") throw new Error("Wrong search identity");
      document.body.innerHTML = ${JSON.stringify(settled)};
      const row = document.querySelector("tr");
      if (row) row.onclick = () => { document.body.innerHTML = ${JSON.stringify(detail)}; };
    };
  </script></body></html>`;
}
