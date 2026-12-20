type PageMode = "adjacent" | "transient" | "found" | "pending" | "not-found" | "grid" | "multiple" | "wrong"
  | "conflicting" | "stale" | "delayed" | "paged" | "hidden-duplicate" | "incomplete" | "unproven-empty" | "stale-transition";

export function processEidPageHtml(mode: PageMode, gridSize = 1) {
  const transaction = mode === "wrong" ? "T009000002" : "T009000001";
  const detail = `<span id="UC_SS_TRANSACT_UC_TRANSACT_ID">${transaction}</span><span id="UC_SS_TRANSACT_APPR_STATUS">Approved</span>
    <a id="NAME$0">Jordan Sampleworker</a>${mode === "multiple" ? '<a id="NAME$1">Another Person</a>' : ""}
    <div>Transaction: ${transaction}, ID: ${mode === "pending" ? "NEW" : "10000001"}, Effdt: 2026-09-28, Unit: SDCMP</div>
    ${mode === "conflicting" ? "<p>No matching values were found</p>" : ""}`;
  const paged = ["paged", "hidden-duplicate"].includes(mode);
  const rows = Array.from({ length: gridSize }, (_, index) =>
    `<tr id="trPTS_CFG_CL_STD_RSL${index}"><td id="PTS_CFG_CL_RSLT_NUI_SRCH0$11$$${index}">T${String(9000001 + index).padStart(9, "0")}</td></tr>`);
  const grid = `<span>1-${gridSize} of ${paged || mode === "incomplete" ? 2 : gridSize}</span>
    ${paged ? '<a href="#">View All</a>' : ""}
    <table>${rows.join("")}</table>`;
  const empty = "<p>No matching values were found</p>";
  const processing = '<div id="WAIT_win0">Processing</div>';
  const settled = ["grid", "adjacent", "incomplete"].includes(mode) || paged ? grid : detail;
  return `<!doctype html><html><body>${mode === "stale" ? empty : ""}
    <input id="UC_SS_TBH_DVW_UC_TRANSACT_ID"><button id="PTS_CFG_CL_WRK_PTS_SRCH_BTN">Search</button><script>
    document.querySelector("button").onclick = () => {
      if (document.querySelector("input").value !== "T009000001") throw new Error("Wrong search identity");
      if (${mode === "unproven-empty"}) {
        document.body.innerHTML = ${JSON.stringify(empty)};
        return;
      }
      if (${mode === "not-found"}) {
        document.body.innerHTML = ${JSON.stringify(processing)};
        setTimeout(() => {
          document.body.innerHTML = ${JSON.stringify(empty)};
        }, 350);
        return;
      }
      if (${["transient", "stale-transition"].includes(mode)}) {
        document.body.innerHTML = ${JSON.stringify(processing + empty)};
        if (${mode === "stale-transition"}) {
          setTimeout(() => {
            document.body.innerHTML = ${JSON.stringify(empty)};
          }, 350);
        }
        setTimeout(() => {
          document.body.innerHTML = ${JSON.stringify(detail)};
        }, ${mode === "transient" ? 250 : 1_250});
        return;
      }
      if (${["delayed", "stale"].includes(mode)}) {
        requestAnimationFrame(() => requestAnimationFrame(() => {
          document.body.innerHTML = ${JSON.stringify(detail)};
        }));
        return;
      }
      document.body.innerHTML = ${JSON.stringify(settled)};
      const row = document.querySelector("tr");
      if (${mode === "adjacent"}) {
        document.querySelector("span").innerText = "1-2 of 2";
        row.insertAdjacentHTML("afterend", '<tr id="trPTS_CFG_CL_STD_RSL1">'
          + '<td id="PTS_CFG_CL_RSLT_NUI_SRCH0$11$$1">T009000001</td><td>Other</td></tr>');
      }
      if (${paged}) document.querySelector("a").onclick = () => {
        document.querySelector("span").innerText = "1-2 of 2";
        row.insertAdjacentHTML("afterend", '<tr id="trPTS_CFG_CL_STD_RSL1">'
          + '<td id="PTS_CFG_CL_RSLT_NUI_SRCH0$11$$1">${mode === "hidden-duplicate" ? "T009000001" : "T009000002"}</td>'
          + '<td id="PTS_CFG_CL_RSLT_NUI_SRCH3$14$$1">Other</td></tr>');
      };
      if (row) row.onclick = () => {
        document.body.innerHTML = ${JSON.stringify(detail)};
      };
    };
  </script></body></html>`;
}
