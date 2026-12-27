import { expect, type Page } from "@playwright/test";
import { usesIndependentDialogReferences } from "./gallery-shards.js";
import { BANNED_PATTERNS, BANNED_PHRASES, BANNED_TERMS, WORD_LIMITS, type StateRuleName } from "./state-rule-limits.js";
import { DIALOG_REFERENCE_SURFACE, DIALOG_REFERENCE_VARIANTS } from "./story-catalogue.js";
import type { Story } from "./story-catalogue.js";
import { fitsViewport } from "./viewport-rule.js";
import { namedAndFocusable } from "./focus-rule.js";
import { primaryButtonAccent, noDeadDisabledControl } from "./control-rules.js";

export interface StateRuleContext {
  readonly page: Page;
  readonly storyId: string;
  readonly story: Story;

  readonly diagnostics: { readonly seen: readonly string[]; readonly settle: () => Promise<void> };

  readonly dialogShapes: Map<string, { readonly storyId: string; readonly shape: Readonly<Record<string, string>> }>;
  readonly recordTabStop?: (activeElement: string) => void;
}

type StateRuleCheck = (context: StateRuleContext) => Promise<readonly string[]>;

const escapePattern = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);

const bannedTerms = BANNED_TERMS.map(term => ({ term, pattern: new RegExp(String.raw`\b${escapePattern(term)}s?\b`, "iu") }));

async function declaredDiagnostics({ page, story, diagnostics }: StateRuleContext): Promise<readonly string[]> {
  if (story.settled !== undefined) await expect(page.locator(story.settled).first(), "the story's settled point").toBeVisible();
  await diagnostics.settle();
  const declared = story.expects ?? [];
  return diagnostics.seen.filter(entry => !declared.some(({ pattern }) => pattern.test(entry)));
}

export async function noBannedText({ page }: StateRuleContext): Promise<readonly string[]> {
  const texts = await page.evaluate(() => {
    const shownPaths = new Set([...document.body.querySelectorAll(".ds-path-value")].map(element => element.textContent?.trim()));
    const lines = document.body.innerText.split("\n").filter(line => !shownPaths.has(line.trim()));
    for (const element of document.body.querySelectorAll("[aria-label], [title], [data-hover-label], [placeholder], [alt]")) {
      for (const attribute of ["aria-label", "title", "data-hover-label", "placeholder", "alt"]) lines.push(element.getAttribute(attribute) ?? "");
    }
    return [...new Set(lines.map(line => line.trim()).filter(line => line !== ""))];
  });
  const found: string[] = [];
  for (const text of texts) {
    for (const phrase of BANNED_PHRASES) if (text.toLowerCase().includes(phrase.toLowerCase())) found.push(`"${phrase}" in "${text}"`);
    for (const { term, pattern } of bannedTerms) if (pattern.test(text)) found.push(`the internal term "${term}" in "${text}"`);
    for (const { name, pattern } of BANNED_PATTERNS) if (pattern.test(text)) found.push(`a ${name} in "${text}"`);
  }
  return found;
}

function wordLimits({ page }: StateRuleContext): Promise<readonly string[]> {
  return page.evaluate(limits => {
    const found: string[] = [];
    function addDescriptions(elements: Set<HTMLElement>) {
      for (const dialog of document.querySelectorAll('[role="dialog"], [role="alertdialog"]')) {
        for (const id of (dialog.getAttribute("aria-describedby") ?? "").split(/\s+/u)) {
          const described = id === "" ? null : document.getElementById(id);
          if (described !== null) elements.add(described);
        }
      }
    }
    for (const [kind, { limit, selector }] of Object.entries(limits)) {
      const elements = new Set(document.querySelectorAll<HTMLElement>(`body :is(${selector})`));
      if (kind === "description") addDescriptions(elements);
      for (const element of elements) {
        const text = element.innerText.trim();
        const words = text === "" ? 0 : text.split(/\s+/u).length;
        if (words > limit) found.push(`the ${kind} "${text}" has ${String(words)} words; the limit is ${String(limit)}`);
      }
    }
    return found;
  }, WORD_LIMITS);
}

function toastTextOnly({ page }: StateRuleContext): Promise<readonly string[]> {
  return page.evaluate(() => {
    const found: string[] = [];
    for (const toast of document.querySelectorAll<HTMLElement>('[data-ds-toast-state]')) {
      const box = toast.getBoundingClientRect();
      if (box.width <= 1 || box.height <= 1) continue;
      const extras = toast.querySelectorAll("button, a[href], input, select, textarea, img, video");
      if (extras.length > 0) found.push(`the toast "${toast.innerText.trim().slice(0, 60)}" holds ${String(extras.length)} control or image; a toast is text only`);
      const sentence = toast.querySelector<HTMLElement>('[data-slot="toast-title"]');
      if (sentence !== null && sentence.getBoundingClientRect().height > 20) found.push(`the toast "${toast.innerText.trim().slice(0, 60)}" takes more than one line`);
    }
    return found;
  });
}

function toastPlacement({ page }: StateRuleContext): Promise<readonly string[]> {
  return page.evaluate(() => {
    const found: string[] = [];
    const panel = document.querySelector('[aria-label="Session Panel"]')?.getBoundingClientRect();
    const overlapsPanel = (box: DOMRect) => panel !== undefined && box.bottom > panel.top && box.top < panel.bottom && box.left < panel.right && panel.left < box.right;
    const shown = [...document.querySelectorAll<HTMLElement>('[data-ds-toast-state]')].filter(toast => { const box = toast.getBoundingClientRect(); return box.width > 1 && box.height > 1; });
    if (shown.length === 0) return found;
    const viewport = document.querySelector('[data-slot="toast-viewport"]');
    const front = shown.find(toast => getComputedStyle(toast).getPropertyValue("--toast-index").trim() === "0");
    if (viewport === null || front === undefined) return ["a toast is shown without a viewport or a front toast"];
    for (const [part, element] of [["toast viewport", viewport], ["front toast", front]] as const) {
      const top = element.getBoundingClientRect().top;
      if (Math.abs(top - 12) > 1) found.push(`the ${part} sits ${String(Math.round(top))}px from the window's top edge, not 12px`);
    }
    for (const toast of shown) {
      const box = toast.getBoundingClientRect();
      const label = `the toast "${toast.innerText.trim().slice(0, 60)}"`;
      const offCentre = Math.abs((box.left + box.right) / 2 - window.innerWidth / 2);
      if (offCentre > 2) found.push(`${label} is ${String(Math.round(offCentre))}px off the horizontal centre`);
      if (overlapsPanel(box)) found.push(`${label} overlaps the Sessions panel`);
      if (box.top < 0 || box.left < 0 || box.right > window.innerWidth || box.bottom > window.innerHeight) found.push(`${label} runs outside the window`);
    }
    return found;
  });
}

function skeletonOnlyWhileFetching({ page, story }: StateRuleContext): Promise<readonly string[]> {
  return page.evaluate(region => {
    const skeletons = [...document.querySelectorAll('[data-slot="skeleton"]')];
    if (skeletons.length === 0) return [];
    if (region === null) return [`${String(skeletons.length)} skeleton shown in a story that is not marked as a slow fetch`];
    const outside = skeletons.filter(skeleton => skeleton.closest(region) === null).length;
    return outside === 0 ? [] : [`${String(outside)} skeleton shown outside the fetching region ${region}`];
  }, story.slowFetch?.region ?? null);
}

interface DialogShape { readonly kind: string;  readonly variant: string | null; readonly shape: Readonly<Record<string, string>> }

function measureDialogs(): DialogShape[] {
  return [...document.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"]')]
    .filter(dialog => dialog.getBoundingClientRect().width > 1)
    .map(dialog => {
      const style = getComputedStyle(dialog);
      const title = dialog.querySelector('h1, h2, h3, [data-slot$="title"]');
      const shape: Record<string, string> = { radius: style.borderRadius, padding: style.padding };
      for (const edge of ["Top", "Right", "Bottom", "Left"] as const) {
        shape[`${edge.toLowerCase()} border`] = `${style[`border${edge}Width`]} ${style[`border${edge}Style`]} ${style[`border${edge}Color`]}`;
      }
      if (title !== null) shape["title size"] = getComputedStyle(title).fontSize;
      for (const part of dialog.children) {
        if (part.getBoundingClientRect().height <= 1) continue;
        const name = title !== null && part.contains(title) ? "header" : part.matches("footer, [data-slot$=\"footer\"]") ? "footer" : "body";
        shape[`${name} padding`] ??= getComputedStyle(part).padding;
      }
      const body = dialog.querySelector('[data-slot="dialog-body"]');
      if (body !== null) shape["body padding"] = getComputedStyle(body).padding;
      const size = dialog.getAttribute("data-size");
      const variant = size === null ? null : `${size}${dialog.hasAttribute("data-band") ? "-band" : ""}`;
      return { kind: [dialog.getAttribute("role"), variant ?? dialog.getAttribute("data-slot") ?? ""].join(":"), variant, shape };
    });
}

async function designSystemDialogShape(page: Pick<Page, "context" | "url">, variant: string): Promise<DialogShape["shape"]> {
  const reference = await page.context().newPage();
  try {
    await reference.goto(new URL("/", page.url()).href);
    await reference.evaluate(story => {
      const mount: unknown = Reflect.get(window, "mount");
      if (typeof mount !== "function") throw new Error("the gallery page exposes no mount function");
      Reflect.apply(mount, window, [{ story }]);
    }, `${DIALOG_REFERENCE_SURFACE}/dialog/${variant}`);
    await expect(reference.locator('[role="dialog"]'), `the reference ${variant} dialog`).toBeVisible();
    const [measured] = await reference.evaluate(measureDialogs);
    if (measured === undefined) throw new Error(`the reference ${variant} dialog could not be measured`);
    return measured.shape;
  } finally {
    await reference.close();
  }
}

type DialogRuleContext = Pick<StateRuleContext, "storyId" | "story" | "dialogShapes"> & {
  readonly page: Pick<Page, "viewportSize" | "evaluate" | "context" | "url">;
};

function compareDialogParts(kind: string, shape: DialogShape["shape"], reference: { storyId: string; shape: DialogShape["shape"] }) {
  const found: string[] = [];
  for (const [part, drawn] of Object.entries(shape)) {
    const expected = reference.shape[part];
    if (expected !== undefined && expected !== drawn) found.push(`a ${kind} dialog has ${part} ${drawn}; ${reference.storyId} draws it with ${expected}`);
  }
  return found;
}

export async function dialogsShareShape({ page, storyId, story, dialogShapes }: DialogRuleContext): Promise<readonly string[]> {
  const viewport = page.viewportSize();
  const found: string[] = [];
  for (const { kind, variant, shape } of await page.evaluate(measureDialogs)) {
    if ((variant === null || !DIALOG_REFERENCE_VARIANTS.includes(variant)) && usesIndependentDialogReferences(storyId)) {
      throw new Error(`${storyId} draws ${kind} with a cross-story reference. Move its story group to the shared-reference gallery shard.`);
    }
    const key = `${kind} at ${String(viewport?.width)}x${String(viewport?.height)}`;
    let reference = dialogShapes.get(key);
    if (reference === undefined && variant !== null && DIALOG_REFERENCE_VARIANTS.includes(variant)) {
      reference = { storyId: "the design system", shape: await designSystemDialogShape(page, variant) };
      dialogShapes.set(key, reference);
    }
    if (reference === undefined) {
      if (story.knownFailures?.["dialogs-share-shape"] === undefined) dialogShapes.set(key, { storyId, shape });
      continue;
    }
    found.push(...compareDialogParts(kind, shape, reference));
  }
  return found;
}

function statusLabelOnTitleLine({ page }: StateRuleContext): Promise<readonly string[]> {
  return page.evaluate(() => {
    const found: string[] = [];
    for (const body of document.querySelectorAll<HTMLElement>("[data-queue-body]")) {
      const title = body.querySelector<HTMLElement>("[data-demo-row-title]")?.getBoundingClientRect();
      const labels = body.querySelector<HTMLElement>("[data-queue-labels]")?.getBoundingClientRect();
      if (title === undefined || labels === undefined || labels.width <= 1) continue;
      const name = body.querySelector<HTMLElement>("[data-demo-row-title]")?.textContent?.trim().slice(0, 40) ?? "";
      if (labels.top >= title.bottom || labels.bottom <= title.top) found.push(`the labels of "${name}" sit under the title, not on its line`);
      else if (labels.left < title.right) found.push(`the labels of "${name}" overlap the title`);
    }
    return found;
  });
}

function pageTitle20px({ page }: StateRuleContext): Promise<readonly string[]> {
  return page.evaluate(() => {
    const found: string[] = [];
    for (const title of document.querySelectorAll<HTMLElement>(".ds-page-heading-title")) {
      if (title.getBoundingClientRect().width <= 1) continue;
      const expected = title.closest(".settings-takeover") === null ? "20px" : "28px";
      const size = getComputedStyle(title).fontSize;
      if (size !== expected) found.push(`the page title "${title.textContent?.trim().slice(0, 40) ?? ""}" is ${size}, not ${expected}`);
    }
    return found;
  });
}

export const STATE_RULES: Readonly<Record<StateRuleName, { readonly check: StateRuleCheck; readonly failure: string }>> = Object.freeze({
  "fits-viewport": { check: fitsViewport, failure: "sideways scroll or clipped text at this size" },
  "no-banned-text": { check: noBannedText, failure: "text an operator must never read" },
  "word-limits": { check: wordLimits, failure: "titles, descriptions or errors over their word limit" },
  "toast-text-only": { check: toastTextOnly, failure: "a toast that holds more than text" },
  "toast-placement": { check: toastPlacement, failure: "a toast that is off top centre, outside the window or over the Sessions panel" },
  "skeleton-only-while-fetching": { check: skeletonOnlyWhileFetching, failure: "a skeleton outside a slow fetch or outside its fetching region" },
  "dialogs-share-shape": { check: dialogsShareShape, failure: "dialogs of one kind that differ in radius, border, title size or padding" },
  "primary-button-accent": { check: primaryButtonAccent, failure: "a primary button that is not the one accent" },
  "no-dead-disabled-control": { check: noDeadDisabledControl, failure: "a control shown switched off with nothing to choose" },
  "named-and-focusable": { check: namedAndFocusable, failure: "an interactive element with no name or no visible focus ring" },
  "status-label-on-title-line": { check: statusLabelOnTitleLine, failure: "a queue card whose status label wraps under the title" },
  "page-title-20px": { check: pageTitle20px, failure: "a page title that is not 20px (28px inside Settings)" },
  "declared-diagnostics": { check: declaredDiagnostics, failure: "console errors, page errors, failed requests or HTTP errors the story does not declare" },
});
