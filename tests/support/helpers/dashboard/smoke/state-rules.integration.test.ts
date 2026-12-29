import assert from "node:assert/strict";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, it } from "vitest";
import { primeSettings, recordMoves, tryDisabledLink } from "../../../../smoke/interaction-probes.js";
import { holdDashboardSkeletonRead, SKELETON_READ_HOLD_MS } from "./hold-dashboard-skeleton-read.js";
import { STATE_RULE_NAMES } from "./state-rule-limits.js";
import { STATE_RULES, type StateRuleContext } from "./state-rules.js";
import { SIGN_IN_STORIES } from "./stories/sign-in-stories.js";
import { storyOf } from "./story-catalogue.js";
import { sceneStubPort } from "../../../fixtures/dashboard/sign-in-story-fixtures.js";

let browser: Browser;
let page: Page;
beforeAll(async () => { browser = await chromium.launch({ headless: true }); });
beforeEach(async () => { page = await browser.newPage(); });
afterEach(async () => { await page.close(); });
afterAll(async () => { await browser.close(); });
function context(): StateRuleContext {
  return { page, storyId: "probe/rule/fixture", story: { title: "Fixture", render: () => null },
    diagnostics: { seen: [], settle: async () => undefined }, dialogShapes: new Map() };
}
it("releases the held file read only after the whole window", async () => {
  await page.clock.install();
  const held = await holdDashboardSkeletonRead(page, { fileName: "fixture.txt" });
  await page.evaluate(() => {
    void new File(["record"], "fixture.txt").arrayBuffer().then(bytes => { document.title = String(bytes.byteLength); });
  });
  await page.waitForFunction(read => read.timing.windowStartedAt !== undefined, held);
  assert.equal(await held.evaluate(read => read.timing.releasedAt), undefined);
  await page.clock.fastForward(SKELETON_READ_HOLD_MS + 1);
  await page.waitForFunction(() => document.title === "6");
  const { windowStartedAt, releasedAt } = await held.evaluate(read => read.timing);
  assert.ok(windowStartedAt !== undefined && releasedAt !== undefined && releasedAt - windowStartedAt >= SKELETON_READ_HOLD_MS);
});
it("primes only the warm Settings opening and closes it before measurement", async () => {
  await page.setContent('<button id="open">Settings</button><section hidden><button aria-label="Back to app, Close settings">Back to app</button></section>');
  await page.evaluate(() => {
    const section = document.querySelector("section");
    if (!section) throw new Error("missing Settings");
    document.querySelector("#open")?.addEventListener("click", () => {
      section.hidden = false;
      document.title += "open";
    });
    section.querySelector("button")?.addEventListener("click", () => {
      section.hidden = true;
      document.title += "close";
    });
  });
  const open = page.locator("#open"), content = page.locator("section");
  await primeSettings("first Settings", page, open, content);
  assert.equal(await page.title(), "");
  await primeSettings("warm Settings", page, open, content);
  assert.equal(await page.title(), "openclose");
  await open.click();
  assert.equal(await page.title(), "opencloseopen");
});
it("exercises the disabled link even where pointer input cannot reach it", async () => {
  await page.setContent('<button disabled style="pointer-events:none">Open runs</button>');
  const button = page.getByRole("button");
  await button.evaluate(element => element.addEventListener("click", () => { document.title = "attempted"; }));
  assert.equal(await button.evaluate(element => document.elementFromPoint(12, 12) === element), false);
  assert.equal((await tryDisabledLink(button)).stayedOnReport, true);
  assert.equal(await page.title(), "attempted");
});
it("ignores toast repositioning between entry and exit", async () => {
  await page.setContent('<div data-slot="toast"></div><aside aria-label="Session Panel"></aside>');
  const moves = await recordMoves(page);
  await page.locator("div").evaluate(toast => {
    const move = () => toast.dispatchEvent(new TransitionEvent("transitionrun", { bubbles: true, propertyName: "transform" }));
    move();
    move();
    toast.setAttribute("data-ending-style", "");
    move();
  });
  assert.deepEqual((await moves.jsonValue()).map(move => move.phase), ["enter", "exit"]);
});
it("allows an ellipsis only with reachable full text", async () => {
  await page.setContent('<div style="width:25px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">Full text here</div>');
  const check = () => STATE_RULES["fits-viewport"].check(context());
  assert.match((await check()).join(" "), /cut off sideways/u);
  await page.locator("div").evaluate(element => { element.setAttribute("title", "Full text here"); });
  assert.deepEqual(await check(), []);
  await page.locator("div").evaluate(element => {
    element.removeAttribute("title");
    element.setAttribute("data-state", "closed");
    element.setAttribute("aria-label", "Full text here");
  });
  assert.deepEqual(await check(), []);
});
it("exempts one pixel clipping boxes from visible text overflow", async () => {
  await page.setContent('<div style="width:1px;height:1px;overflow:hidden">Accessible description</div>');
  assert.deepEqual(await STATE_RULES["fits-viewport"].check(context()), []);
  await page.locator("div").evaluate(element => { element.setAttribute("style", "width:5px;height:5px;overflow:hidden"); });
  assert.ok((await STATE_RULES["fits-viewport"].check(context())).length > 0);
});
const ring = "<style>button:focus {outline: 3px solid blue}</style>";
const tabs = '<div role="tablist" tabindex="-1" aria-label="Sections"><button role="tab" aria-selected="true">First</button></div>';
const focus = () => STATE_RULES["named-and-focusable"].check(context());
it("finds the focus edge a message field draws on the box around it, and reports a box that draws none", async () => {
  const field = '<form data-slot="input-group"><textarea aria-label="Message" style="outline:none"></textarea></form>';
  await page.setContent(`<style>form:has(textarea:focus-visible) {box-shadow: inset 0 0 0 1px blue}</style>${field}`);
  assert.deepEqual(await focus(), []);
  await page.setContent(field);
  assert.deepEqual(await focus(), ['"Message" shows no focus ring']);
});
it("delegates tab list focus only to an enabled selected tab", async () => {
  await page.setContent(ring + tabs);
  assert.deepEqual(await focus(), []);
  await page.getByRole("tab").evaluate(element => element.setAttribute("disabled", ""));
  assert.match((await focus()).join(" "), /Sections.*cannot be reached/u);
});
it("walks a native date field's segments and still reports one that holds Tab", async () => {
  await page.setContent("<style>:focus {outline: 3px solid blue}</style>"
    + '<input type="date" aria-label="From"><input type="month" aria-label="Month"><button>Run</button>');
  assert.deepEqual(await focus(), []);
  await page.getByLabel("From").evaluate(field => field.addEventListener("keydown", event => event.preventDefault()));
  assert.match((await focus()).join(" "), /Run.*cannot be reached/u);
});
it("lets the previous focus ring clear before reading unfocused styles", async () => {
  await page.setContent("<button>Run</button>");
  await page.getByRole("button").evaluate(button => {
    button.addEventListener("focus", () => { button.style.outline = "3px solid blue"; });
    button.addEventListener("blur", () => queueMicrotask(() => { button.style.outline = "none"; }));
    button.focus();
  });
  assert.deepEqual(await focus(), []);
});
it("waits for delayed arrow navigation inside a widget", async () => {
  await page.setContent(ring + tabs.replace("</div>", '<button role="tab" tabindex="-1">Next</button></div>'));
  await page.evaluate(() => {
    const [first, next] = document.querySelectorAll("button");
    first.onkeydown = event => { if (event.key === "ArrowRight") window.setTimeout(() => next.focus(), 30); };
  });
  assert.deepEqual(await focus(), []);
});
it.each([2, 1])("walks a bounded grid from index %i and flags only a stranded cell", async start => {
  await page.setContent(ring + '<div role="grid"><button>First</button><button>Middle</button><button>Last</button></div>');
  await page.evaluate(initial => {
    const cells = document.querySelectorAll("button");
    for (const [i, cell] of cells.entries()) {
      cell.tabIndex = i === initial ? 0 : -1;
      cell.onfocus = () => { for (const other of cells) other.tabIndex = other === cell ? 0 : -1; };
      cell.onkeydown = event => {
        if (event.key === "ArrowLeft") cells[i - 1]?.focus();
        if (event.key === "ArrowRight") cells[i + 1]?.focus();
      };
    }
  }, start);
  assert.deepEqual(await focus(), []);
  await page.getByRole("grid").evaluate(grid => grid.insertAdjacentHTML("afterbegin", '<button tabindex="-1">Stranded</button>'));
  assert.deepEqual(await focus(), ['"Stranded" cannot be reached with the keyboard']);
});

async function openFocusGuards(guards: "leave late" | "stay") {
  await page.evaluate(leaveLate => {
    const [start, end] = (["afterbegin", "beforeend"] as const).map(place => {
      const guard = document.createElement("span");
      guard.tabIndex = 0;
      guard.setAttribute("data-radix-focus-guard", "");
      document.body.insertAdjacentElement(place, guard);
      return guard;
    });
    const remove = () => {
      start.remove();
      end.remove();
    };
    if (leaveLate) {
      end.addEventListener("focus", () => window.setTimeout(remove, 200));
      start.addEventListener("focus", () => queueMicrotask(remove));
    }
  }, guards === "leave late");
  await page.getByLabel("Filter").focus();
}

it("waits for a closing popover's focus guards to leave before the next Tab", async () => {
  await page.setContent('<style>:focus {outline: 3px solid blue}</style><button>First</button><button>Second</button><input aria-label="Filter">');
  await openFocusGuards("leave late");
  assert.deepEqual(await focus(), []);
});
it.each(["leave late", "stay"] as const)("still reports an unreachable control and a focus trap when focus guards %s", async guards => {
  await page.setContent("<style>:focus {outline: 3px solid blue}</style>"
    + '<button tabindex="-1">Skipped</button><div role="dialog" aria-label="Setup"><button>First</button><button>Second</button><button>Third</button></div>'
    + '<input aria-label="Filter">');
  await page.getByRole("button", { name: "Second" }).evaluate(second => {
    second.onkeydown = event => {
      if (event.key !== "Tab") return;
      event.preventDefault();
      document.querySelector<HTMLElement>('[role="dialog"] button')?.focus();
    };
  });
  await openFocusGuards(guards);
  assert.deepEqual(await focus(), ["Skipped", "Third", "Filter"].map(label => `"${label}" cannot be reached with the keyboard`));
});
it("rejects queue labels that wrap below or overlap the title", async () => {
  await page.setContent('<div data-queue-body><span data-demo-row-title>Run</span><span data-queue-labels>Done</span></div>');
  const check = () => STATE_RULES["status-label-on-title-line"].check(context());
  assert.deepEqual(await check(), []);
  const labels = page.locator("[data-queue-labels]");
  await labels.evaluate(element => element.setAttribute("style", "display:block"));
  assert.match((await check()).join(" "), /under the title/u);
  await labels.evaluate(element => element.setAttribute("style", "margin-left:-5px"));
  assert.match((await check()).join(" "), /overlap/u);
});

it("runs diagnostics after focus and before queue and title geometry checks", () => {
  assert.deepEqual(STATE_RULE_NAMES.slice(-4), ["named-and-focusable", "declared-diagnostics", "status-label-on-title-line", "page-title-20px"]);
});

it("leaves a normal sign-in scene action unanswered", async () => {
  const pending = sceneStubPort({ step: "duo" }).cancel();
  assert.equal(await Promise.race([pending.then(() => "answered"), new Promise(resolve => setImmediate(resolve, "pending"))]), "pending");
});

it("requires a visible cause for a startup refusal", () => {
  assert.equal(storyOf(SIGN_IN_STORIES, "sign-in/problem/browser-closure-unproved").ready, '[data-start-failure-cause]');
});

it("resets focus after dialog dismissal restores its trigger", async () => {
  await page.setContent('<button>Cancel setup</button><div role="dialog" hidden><button>Cancel setup</button></div>');
  await page.evaluate(() => {
    const [trigger, confirm] = document.querySelectorAll("button");
    const dialog = document.querySelector("div");
    if (!dialog) throw new Error("missing dialog");
    trigger.onclick = () => { dialog.hidden = false; };
    confirm.onclick = () => {
      dialog.hidden = true;
      window.setTimeout(() => {
        trigger.focus();
        document.title = "restored";
      }, 30);
    };
  });
  const story = storyOf(SIGN_IN_STORIES, "sign-in/action/cancelling");
  assert.ok(story.play);
  await story.play(page);
  assert.equal(await page.title(), "restored");
  assert.equal(await page.evaluate(() => document.activeElement === document.body), true);
});

it("reproduces the closing dialog restoring Duo setup heading focus after the cancelling story's reset", async () => {
  await page.setContent(`${ring}<h2 tabindex="-1">Set up Duo</h2><button>Cancel setup</button><div role="dialog" hidden><button>Cancel setup</button></div>`);
  await page.evaluate(() => {
    const [trigger, confirm] = document.querySelectorAll("button");
    const heading = document.querySelector("h2"), dialog = document.querySelector("div");
    if (!heading || !dialog) throw new Error("missing scene");
    trigger.onclick = () => { dialog.hidden = false; };
    confirm.onclick = () => {
      dialog.hidden = true;
      trigger.textContent = "Cancelling…";
      trigger.disabled = true;
      window.setTimeout(() => { heading.focus(); }, 30);
    };
  });
  const story = storyOf(SIGN_IN_STORIES, "sign-in/action/cancelling");
  assert.ok(story.play);
  await story.play(page);
  assert.equal(await page.evaluate(() => document.activeElement === document.body), true);
  const heading = page.getByRole("heading", { name: "Set up Duo", exact: true });
  await heading.focus();
  assert.equal(await heading.evaluate(element => element === document.activeElement), true);
  assert.deepEqual(await focus(), []);
  assert.equal(await page.getByRole("button", { name: "Cancelling…", exact: true }).isDisabled(), true);
});

it("uses a scene control until a finished-state message is declared", () => {
  assert.equal(storyOf(SIGN_IN_STORIES, "sign-in/step/duo").ready, '[aria-label="Duo methods"]');
  assert.equal(storyOf(SIGN_IN_STORIES, "sign-in/action/finishing").ready, 'text="Finishing…"');
});

it("advances the setup story clock by the declared milliseconds", async () => {
  await page.clock.install();
  await page.evaluate(() => {
    window.setTimeout(() => { document.title = "advanced"; }, 10000);
  });
  const story = storyOf(SIGN_IN_STORIES, "sign-in/action/opening-slow");
  assert.ok(story.play);
  assert.equal(story.clock, true);
  await story.play(page);
  assert.equal(await page.title(), "advanced");
});

async function openMenu(fault = "") {
  await page.setContent(ring + '<button aria-expanded="true" aria-controls="choices" aria-haspopup="menu">Choose</button>'
    + '<div role="menu" id="choices"><button role="menuitem" tabindex="-1">First</button>'
    + '<button role="menuitem" tabindex="-1">Middle</button><button role="menuitem" tabindex="-1">Last</button></div>');
  await page.evaluate(problem => {
    const [trigger, first, middle, last] = document.querySelectorAll("button");
    const menu = document.getElementById("choices")!;
    const items = problem === "skip" ? [first, last] : [first, middle, last];
    if (problem === "unnamed") middle.textContent = "";
    if (problem === "ring") first.style.outline = "none";
    if (problem === "behind") document.body.insertAdjacentHTML("beforeend", '<button tabindex="-1">Behind</button>');
    if (problem === "presentation") menu.insertAdjacentHTML("beforeend", '<button role="presentation" tabindex="-1">Action</button>');
    menu.onkeydown = event => {
      const index = items.findIndex(item => item === document.activeElement);
      if (event.key === "ArrowDown") items[(index + 1) % items.length].focus();
      if (event.key === "ArrowUp") items[(index + items.length - 1) % items.length].focus();
      if (event.key === "Home") first.focus();
      if (event.key === "End") last.focus();
      if (event.key === "Tab" || event.key === "Escape") {
        menu.hidden = true;
        trigger.ariaExpanded = "false";
        if (problem !== "return") trigger.focus();
      }
    };
    if (problem !== "lost") first.focus();
  }, fault);
}

it("walks an open menu before Tab dismisses it and checks the trigger again on the page", async () => {
  await openMenu();
  assert.deepEqual(await focus(), []);
  assert.equal(await page.getByRole("menu").count(), 0);
});

it.each([
  ["skip", /"Middle" cannot be reached/u],
  ["lost", /lost focus/u],
  ["return", /Escape did not return focus/u],
  ["unnamed", /has no name/u],
  ["presentation", /"Action" cannot be reached/u],
  ["behind", /"Behind" cannot be reached/u],
  ["ring", /"First" shows no focus ring/u],
] as const)("reports the open menu fault %s", async (fault, expected) => {
  await openMenu(fault);
  assert.match((await focus()).join(" "), expected);
});

it.each(["enter", "leave", "neither"] as const)("checks the submenu keys when %s is broken", async fault => {
  await openMenu();
  await page.evaluate(problem => {
    const parent = document.querySelector<HTMLButtonElement>("button[role=menuitem]")!;
    parent.setAttribute("aria-haspopup", "menu");
    parent.setAttribute("aria-controls", "child");
    document.body.insertAdjacentHTML("beforeend", '<div id="child" role="menu"><button role="menuitem" tabindex="-1">Child</button></div>');
    const child = document.getElementById("child")!;
    const item = child.querySelector("button")!;
    item.focus();
    parent.addEventListener("keydown", event => {
      if (event.key === "ArrowRight" && problem !== "enter") {
        child.hidden = false;
        item.focus();
      }
    });
    child.onkeydown = event => {
      if (event.key === "Escape" || (event.key === "ArrowLeft" && problem !== "leave")) {
        child.hidden = true;
        parent.focus();
      }
    };
  }, fault);
  const found = await focus();
  if (fault === "neither") assert.deepEqual(found, []);
  else assert.match(found.join(" "), fault === "enter" ? /ArrowRight/u : /ArrowLeft/u);
});

it.each(["passive", "action", "tab stop", "listener"] as const)("checks a %s presentation wrapper around a listbox", async kind => {
  await page.setContent('<style>[role=option][data-current], button:focus {outline: 3px solid blue}</style>'
    + '<button role="combobox" aria-label="Pick" aria-controls="options" aria-expanded="true" aria-activedescendant="one">Pick</button>'
    + '<div role="presentation" tabindex="-1" data-base-ui-focusable><div id="options" role="listbox">'
    + '<div role="option" id="one" data-current>One</div><div role="option" id="two">Two</div></div></div>');
  await page.evaluate(mode => {
    const trigger = document.querySelector("button")!;
    const wrapper = document.querySelector("div")!;
    if (mode === "listener") {
      wrapper.style.padding = "12px";
      wrapper.addEventListener("click", event => {
        if (event.target === wrapper) trigger.removeAttribute("aria-activedescendant");
      });
    }
    if (mode === "action") wrapper.onclick = () => trigger.click();
    if (mode === "tab stop") wrapper.tabIndex = 0;
    trigger.onkeydown = event => {
      if (event.key === "Escape") {
        trigger.ariaExpanded = "false";
        trigger.removeAttribute("aria-activedescendant");
        wrapper.hidden = true;
        return;
      }
      const next = event.key === "ArrowDown" || event.key === "End" ? "two" : "one";
      trigger.setAttribute("aria-activedescendant", next);
      wrapper.querySelector("[data-current]")?.removeAttribute("data-current");
      document.getElementById(next)?.setAttribute("data-current", "");
    };
    trigger.focus();
  }, kind);
  const found = await focus();
  if (kind === "passive") assert.deepEqual(found, []);
  else assert.match(found.join(" "), /"One\s+Two" cannot be reached/u);
});

async function openCalendar() {
  await page.setContent(ring + '<button aria-controls="calendar" aria-haspopup="menu" aria-expanded="true">Dates</button>'
    + '<div id="calendar" role="menu" tabindex="-1" data-base-ui-focusable><div><button>Previous month</button><div role="grid">'
    + '<button role="button" tabindex="-1">Monday</button><button role="button">Tuesday</button></div></div></div>');
  await page.evaluate(() => {
    const [trigger, , first, second] = document.querySelectorAll("button");
    const panel = document.getElementById("calendar")!;
    panel.onkeydown = event => {
      if (event.key === "ArrowLeft") first.focus();
      if (event.key === "ArrowRight") second.focus();
      if (event.key === "Escape") {
        panel.hidden = true;
        trigger.ariaExpanded = "false";
        trigger.focus();
      }
    };
    second.focus();
  });
}

it("walks the dates and the header buttons before returning to the date trigger", async () => {
  await openCalendar();
  assert.deepEqual(await focus(), []);
});

it("reports a named calendar shell even when the dates fill it", async () => {
  await openCalendar();
  await page.locator("#calendar").evaluate(panel => { panel.ariaLabel = "Date panel"; });
  assert.match((await focus()).join(" "), /"Date panel" cannot be reached/u);
});

it("reports a tabbable calendar shell with a separate padding action", async () => {
  await openCalendar();
  await page.locator("#calendar").evaluate((panel: HTMLElement) => {
    panel.tabIndex = 0;
    panel.style.padding = "10px";
    panel.addEventListener("click", event => {
      if (event.target === panel) panel.hidden = true;
    });
  });
  assert.match((await focus()).join(" "), /"Previous month\s*Monday\s*Tuesday" has no name/u);
});

it.each(["other menu", "beside list"])("reports an unwalked action in the %s on dismissal", async kind => {
  await openMenu();
  await page.evaluate(mode => {
    const menu = document.getElementById("choices")!;
    const outer = document.createElement("div");
    outer.setAttribute("role", "menu");
    if (mode === "other menu") {
      outer.id = "other";
      document.body.insertAdjacentHTML("beforeend", '<button aria-expanded="true" aria-controls="other">Other</button>');
      document.body.append(outer);
    } else {
      menu.before(outer);
      outer.append(menu);
      menu.querySelector("button")!.focus();
    }
    outer.insertAdjacentHTML("beforeend", '<button class="missed" tabindex="-1"></button>');
    menu.addEventListener("keydown", event => { if (event.key === "Escape") outer.hidden = true; });
  }, kind);
  assert.match((await focus()).join(" "), /missed.*not checked/u);
});

it("rejects a keyboard mode that recolors all menu items together", async () => {
  await openMenu();
  await page.addStyleTag({ content: "button[role] {outline:none !important; background:blue} .keys button {background:green}" });
  await page.locator("#choices").evaluate(menu => menu.addEventListener("keydown", () => menu.classList.add("keys")));
  assert.match((await focus()).join(" "), /"Middle" shows no focus ring/u);
});

it.each([true, false])("checks the opening search field with outline enabled %s", async outlined => {
  await openMenu();
  await page.locator("#choices").evaluate((menu, enabled) => {
    menu.insertAdjacentHTML("afterbegin", '<input aria-label="Find" style="outline:none">');
    const field = menu.querySelector("input")!;
    field.onkeydown = event => { if (event.key === "Home") event.stopPropagation(); };
    field.onblur = () => queueMicrotask(() => { field.style.outline = "none"; });
    field.onfocus = () => { if (enabled) field.style.outline = "3px solid blue"; };
    field.focus();
  }, outlined);
  assert.deepEqual(await focus(), outlined ? [] : ['"Find" shows no focus ring']);
});

it("does not grant virtual focus to siblings of a menu item", async () => {
  await openMenu();
  await page.locator("#choices").evaluate((menu: HTMLElement) => {
    const items = [...menu.querySelectorAll("button")];
    items.forEach((item, index) => { item.id = String(index); });
    let current = 0;
    menu.onkeydown = event => {
      if (event.key === "Escape") {
        menu.hidden = true;
        document.querySelector("button")!.focus();
        return;
      }
      items[current].style.outline = "none";
      if (event.key === "ArrowDown") current = (current + 1) % items.length;
      if (event.key === "ArrowUp") current = (current + 2) % items.length;
      if (event.key === "Home") current = 0;
      if (event.key === "End") current = 2;
      items[0].setAttribute("aria-activedescendant", String(current));
      items[current].style.outline = "3px solid blue";
    };
  });
  assert.match((await focus()).join(" "), /"Middle" cannot be reached/u);
});

it("requires keyboard reentry to the initially focused list item", async () => {
  await openMenu("skip");
  await page.getByRole("menuitem", { name: "Middle" }).focus();
  assert.match((await focus()).join(" "), /"Middle" cannot be reached/u);
});

it("checks the page after Escape closes a menu without restoring focus", async () => {
  await openMenu("return");
  await page.locator("body").evaluate(body => body.insertAdjacentHTML("beforeend", '<button tabindex="-1">Behind</button>'));
  const errors = (await focus()).join(" ");
  assert.match(errors, /Escape did not return focus/u);
  assert.match(errors, /"Behind" cannot be reached/u);
});

it("rejects shared key colors despite different permanent borders", async () => {
  await openMenu();
  await page.addStyleTag({ content: "#choices button {outline:none;background:blue} #choices.keys button {background:green}" });
  await page.locator("#choices").evaluate(menu => {
    menu.querySelectorAll("button").forEach((button, i) => { button.style.borderColor = ["red", "black", "white"][i]; });
    menu.addEventListener("keydown", () => menu.classList.toggle("keys"));
  });
  assert.match((await focus()).join(" "), /"Middle" shows no focus ring/u);
});

it.each(["outline", "none", "hidden only"])("checks a single menu item with style %s", async style => {
  await openMenu(style === "outline" ? "" : "ring");
  if (style === "hidden only") await page.addStyleTag({ content: "#choices[hidden] button {background:green}" });
  await page.locator("#choices button:not(:first-child)").evaluateAll(items => items.forEach(item => item.remove()));
  assert.deepEqual(await focus(), style === "outline" ? [] : ['"First" shows no focus ring']);
});

it.each(["8px", "9px", "8px 8px 8px 9px", "thick border"])("checks calendar shell insets with %s", async mode => {
  await openCalendar();
  await page.locator("#calendar").evaluate((panel: HTMLElement, value) => {
    panel.style.padding = value === "thick border" ? "8px" : value;
    panel.style.border = value === "thick border" ? "2px solid" : value === "9px" ? "none" : "1px solid";
  }, mode);
  const found = await focus();
  if (mode === "8px") assert.deepEqual(found, []);
  else assert.match(found.join(" "), /Previous month.*cannot be reached/su);
});

it.each([
  ["option", '<div role="option" style="height:20px"></div>'],
  ["transparent input", '<label>Behind<input type="checkbox" style="opacity:0"></label>'],
  ["transparent button", '<style>button.pin:not(:focus){opacity:0}</style><button class="pin" style="outline:none">Behind</button>'],
] as const)("checks the surviving %s after dismissal", async (kind, markup) => {
  await openMenu();
  await page.locator("body").evaluate((body, html) => body.insertAdjacentHTML("beforeend", html), markup);
  if (kind === "option") assert.match((await focus()).join(" "), /has no name/u);
  else assert.deepEqual(await focus(), ['"Behind" shows no focus ring']);
});

it.each(["", "behind"])("accepts an equivalent replacement button with id '%s'", async id => {
  await openMenu();
  await page.evaluate(value => {
    const button = document.createElement("button");
    button.id = value;
    button.textContent = "Behind";
    document.body.append(button);
    document.getElementById("choices")!.addEventListener("keydown", event => { if (event.key === "Escape") button.replaceWith(button.cloneNode(true)); });
  }, id);
  assert.deepEqual(await focus(), []);
});

it("keeps a tabbable menu in the keyboard inventory", async () => {
  await openMenu();
  await page.locator("#choices").evaluate(menu => menu.setAttribute("aria-label", "Choices panel"));
  await page.locator("#choices").evaluate((menu: HTMLElement) => { menu.tabIndex = 0; });
  assert.match((await focus()).join(" "), /"Choices panel" cannot be reached/u);
});

it("blurs only once before taking the page inventory", async () => {
  await page.setContent(ring + '<button>A</button><button>B</button><button tabindex="-1">Behind</button>');
  await page.evaluate(() => {
    const [a, b, behind] = document.querySelectorAll("button");
    a.onblur = () => b.focus();
    b.onblur = () => { behind.hidden = true; };
    a.focus();
  });
  assert.match((await focus()).join(" "), /Behind.*cannot be reached/u);
});

it.each(["option", "button"])("checks the input combobox virtual target with role %s", async role => {
  await page.setContent(ring + '<input aria-label="Pick" role="combobox" aria-expanded="true" aria-controls="list" aria-activedescendant="middle">'
    + '<div role="listbox" id="list"><div role="option" id="first">First</div><div role="' + role + '" id="middle">Middle</div><div role="option" id="last">Last</div></div>');
  await page.evaluate(() => {
    const field = document.querySelector("input")!;
    field.focus();
    field.onkeydown = event => {
      if (event.key === "Home") return;
      if (event.key === "Escape") {
        document.getElementById("list")!.hidden = true;
        field.ariaExpanded = "false";
        field.removeAttribute("aria-activedescendant");
      } else field.setAttribute("aria-activedescendant", event.key === "ArrowUp" ? "first" : "last");
    };
  });
  const result = (await focus()).join(" ");
  assert.match(result, role === "option" ? /Middle.*cannot be reached/u : /lost focus/u);
});
