import assert from "node:assert/strict";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, it } from "vitest";
import { wrongPointers } from "./pointer-rule.js";

let browser: Browser;
let page: Page;
beforeAll(async () => { browser = await chromium.launch({ headless: true }); });
beforeEach(async () => { page = await browser.newPage(); });
afterEach(async () => { await page.close(); });
afterAll(async () => { await browser.close(); });

it("reads the pointers of controls the page replaces right after they are found", async () => {
  await page.setContent('<style>button{cursor:pointer}button:disabled{cursor:default}</style>'
    + '<main><button aria-label="History"></button><button disabled>Send message</button></main>');
  await page.evaluate(() => {
    const find = document.querySelectorAll.bind(document);
    Object.defineProperty(document, "querySelectorAll", { value: (controls: string) => {
      const found = find(controls);
      queueMicrotask(() => {
        const main = document.querySelector("main")!;
        main.replaceWith(main.cloneNode(true));
        document.title = "replaced";
      });
      return found;
    } });
  });
  assert.deepEqual(await wrongPointers(page, "button"), []);
  assert.equal(await page.title(), "replaced");
});

it.each([["open", ""], ["hidden", "hidden inert"]])("names controls with the wrong pointer in the %s drawer", async (_, attributes) => {
  await page.setContent('<style>button{cursor:pointer}.arrow{cursor:default}</style>'
    + `<section ${attributes}><button class="arrow" aria-label="History"></button><button>New chat</button>`
    + '<button disabled>Add files</button><button aria-disabled="true">Send message</button>'
    + '<button class="arrow" disabled>Rename</button></section>');
  assert.deepEqual(await wrongPointers(page, "button"), ["History", "Add files", "Send message"]);
});
