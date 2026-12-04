import assert from "node:assert/strict";
import { chromium, type Browser } from "playwright";
import { afterEach, describe, it } from "vitest";
import { searchPersonMatchOnPage } from "../../../../../src/backend/systems/ucpath/driver/person-match-operation.js";

/** Synthetic PeopleSoft modal: a ptModContainer holding the message and the `#ICOK` button, added to the top document. */
const SHELL = `<!doctype html><body>
<iframe id="main_target_win0" src="/search-frame"></iframe>
<script>
  window.showModal = (text) => {
    const box = document.createElement("div");
    box.id = "ptModContainer_1";
    box.innerHTML = '<div id="ptModContent_1"><span id="alertmsg"></span><a id="#ICOK" href="#">OK</a></div>';
    box.querySelector("#alertmsg").textContent = text;
    box.querySelector("a").addEventListener("click", (event) => { event.preventDefault(); box.remove(); });
    document.body.append(box);
  };
</script></body>`;

const FRAME = (dialog: string) => `<!doctype html><body>
<select id="HCR_SM_PARM_VW_SM_TYPE"><option value="P">Person</option></select>
<input id="HCR_SM_PARM_VW_SM_PARM_CD"><button id="PTS_CFG_CL_WRK_PTS_SRCH_BTN">Load</button>
<input id="DERIVED_HCR_SM_SM_RSLT_CD">
<input id="DERIVED_HCR_SM_SM_CHAR_INPUT$0"><a id="DERIVED_HCR_SM_SM_CHAR_INPUT$prompt$0" href="#">Look up</a>
<input id="DERIVED_HCR_SM_SM_CHAR_INPUT$1"><input id="DERIVED_HCR_SM_SM_CHAR_INPUT$2"><input id="DERIVED_HCR_SM_SM_DATE_INPUT$3">
<button id="DERIVED_HCR_SM_SM_SEARCH_BTN">Search</button>
<script>
  document.getElementById("DERIVED_HCR_SM_SM_CHAR_INPUT$prompt$0").addEventListener("click", (event) => { event.preventDefault(); parent.showModal("No prompt values"); });
  document.getElementById("DERIVED_HCR_SM_SM_SEARCH_BTN").addEventListener("click", () => parent.showModal(${JSON.stringify(dialog)}));
</script></body>`;

const input = { lastName: "Example", firstName: "Person", dob: "01/15/2000", ssn: "123456789" };
let browser: Browser | undefined;
afterEach(async () => { await browser?.close(); browser = undefined; });

async function searchWithDialog(dialog: string) {
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.route("**/*", route => route.fulfill({ contentType: "text/html",
    body: new URL(route.request().url()).pathname === "/search-frame" ? FRAME(dialog) : SHELL }));
  const output = await searchPersonMatchOnPage(() => undefined, page, input);
  return { output, modals: await page.locator('[id="#ICOK"]').count() };
}

describe("UCPath Match search dialog after Search", () => {
  it("reads a no-results dialog as no match and dismisses it", async () => {
    const { output, modals } = await searchWithDialog("No matching values were found.");
    assert.deepEqual(output, { hits: [], confirmed: [], dropped: [] });
    assert.equal(modals, 0);
  });

  it("fails loud with the text of an error dialog", async () => {
    await assert.rejects(searchWithDialog("A system error occurred."), /UCPath Match returned an error dialog: A system error occurred\. OK/u);
  });
});
