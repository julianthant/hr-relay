import { expect, type Locator } from "@playwright/test";

export async function watchListTop(review: Locator) {
  const positions = await review.evaluateHandle(dialog => {
    const list = dialog.querySelector('[aria-label="Record review cards"]');
    if (!list) throw new Error("Missing review cards");
    const header = dialog.querySelector("header");
    if (!header) throw new Error("Missing review header");
    const tops = new Set([header.getBoundingClientRect().bottom]);
    const record = () => { tops.add(list.getBoundingClientRect().top); };
    record();
    const observer = new MutationObserver(record);
    observer.observe(dialog, { subtree: true, childList: true, attributes: true, characterData: true });
    return { tops, observer, record };
  });
  return async () => {
    const seen = await positions.evaluate(({ tops, observer, record }) => {
      record();
      observer.disconnect();
      return [...tops];
    });
    expect(seen, "the review list stays at its original top").toHaveLength(1);
  };
}

async function watchCardLayout(review: Locator) {
  const layouts = await review.getByLabel("Record review cards", { exact: true }).evaluateHandle(list => {
    const seen = { text: new Set<string>(), checkbox: new Set<string>() };
    const record = () => {
      const origin = list.getBoundingClientRect().top - list.scrollTop;
      const cards = [...list.querySelectorAll("[data-review-record-id]")].map(card => {
        const box = card.getBoundingClientRect(), name = card.querySelector("[data-ocr-review-heading]")?.getBoundingClientRect();
        return [box.top - origin, box.height, name?.left, name === undefined ? undefined : name.top - origin, name?.height];
      });
      const held = list.querySelector('[aria-label="Record selection"] [role="checkbox"]') === null;
      seen[held ? "text" : "checkbox"].add(JSON.stringify([list.getBoundingClientRect().top, cards]));
    };
    record();
    const observer = new MutationObserver(record);
    observer.observe(list, { subtree: true, childList: true, attributes: true, characterData: true });
    return { ...seen, observer };
  });
  return {
    read: () => layouts.evaluate(({ text, checkbox }) => ({ text: [...text], checkbox: [...checkbox] })),
    stop: () => layouts.evaluate(({ observer }) => observer.disconnect()),
  };
}

export async function checkRepairLayout(review: Locator, street: Locator, states: Locator) {
  const discard = review.getByRole("button", { name: "Discard local changes", exact: true });
  await expect(discard).toBeVisible();
  await expect(review.getByText("Record 2 · Not selected", { exact: true })).toHaveCSS("white-space", "nowrap");
  const layouts = await watchCardLayout(review);
  await street.press("End");
  await street.press("s");
  await expect.poll(async () => (await layouts.read()).checkbox.length, { message: "typing brings the checkboxes back" }).toBeGreaterThan(0);
  await expect(states, "a pause shows the selection as text again").toHaveCount(2);
  const { text, checkbox } = await layouts.read();
  expect(text, "every card keeps one layout while its selection shows as text").toHaveLength(1);
  expect(checkbox, "no card or name moves or changes height when the checkbox returns").toEqual(text);
  await layouts.stop();
  await expect(discard).toBeVisible();
}
