import type { Locator } from "playwright";
import type { manualClock } from "../../../../../src/rules/time/clock.js";

export class FakeField {
  value: string;
  readonly selectAllSilentlyFails: boolean;
  readonly log: string[] = [];
  readonly pressSequentiallyCalls: string[] = [];
  readonly maskTransitions: Array<Readonly<{
    requested: string;
    before: string;
    afterMonth: string;
    afterDay: string;
    afterYear: string;
  }>> = [];
  private clock: ReturnType<typeof manualClock> | null = null;
  private selectionStart = 0;
  private selectionEnd = 0;

  constructor(initial: string, selectAllSilentlyFails = false) {
    if (initial.length === 0) {
      throw new Error("fake range field: WFD's Select range field must start with its non-empty default");
    }
    this.value = initial;
    this.selectAllSilentlyFails = selectAllSilentlyFails;
  }

  bindClock(clock: ReturnType<typeof manualClock>): void {
    this.clock = clock;
  }

  count(): Promise<number> {
    return Promise.resolve(1);
  }

  click(): Promise<void> {
    if (this.selectAllSilentlyFails) {
      this.selectionStart = 7;
      this.selectionEnd = 8;
    } else {
      this.selectionStart = 0;
      this.selectionEnd = 2;
    }
    return Promise.resolve();
  }

  fill(value: string): Promise<void> {
    throw new Error(
      `fake range field: fill(${JSON.stringify(value)}) is not a valid operation on WFD's masked range field`,
    );
  }

  pressSequentially(value: string): Promise<void> {
    this.log.push(`type:${value}`);
    this.pressSequentiallyCalls.push(value);
    if (!this.selectAllSilentlyFails && this.selectionStart === 0 && this.selectionEnd === 2) {
      const current = /^(\d{2})\/(\d{2})\/(\d{4})$/u.exec(this.value);
      const requested = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/u.exec(value);
      if (current === null || requested === null) {
        throw new Error(
          `fake range field: masked overtype requires MM/DD/YYYY current and M/D/YYYY requested dates; `
          + `received ${JSON.stringify(this.value)} and ${JSON.stringify(value)}`,
        );
      }
      const wantedMonth = requested[1].padStart(2, "0");
      const wantedDay = requested[2].padStart(2, "0");
      const wantedYear = requested[3];
      const afterMonth = `${wantedMonth}/${current[2]}/${current[3]}`;
      const afterDay = `${wantedMonth}/${wantedDay}/${current[3]}`;
      const afterYear = `${wantedMonth}/${wantedDay}/${wantedYear}`;
      this.maskTransitions.push({ requested: value, before: this.value, afterMonth, afterDay, afterYear });
      this.value = afterYear;
    } else if (this.selectAllSilentlyFails) {
      const firstTypedDigit = /\d/u.exec(value)?.[0];
      if (firstTypedDigit === undefined) {
        throw new Error("fake range field: the silently-failed select-all case requires a typed digit");
      }

      this.value = `${this.value.slice(0, this.selectionStart)}${firstTypedDigit}${this.value.slice(this.selectionEnd)}`;
    } else {
      throw new Error(
        `fake range field: typing began from unmodeled selection ${String(this.selectionStart)}..${String(this.selectionEnd)}`,
      );
    }
    this.selectionStart = this.value.length;
    this.selectionEnd = this.value.length;
    return Promise.resolve();
  }

  press(key: string): Promise<void> {
    if (key !== "ControlOrMeta+a") {
      throw new Error(`fake range field: unexpected key ${JSON.stringify(key)}`);
    }
    this.log.push("select-all");
    return Promise.resolve();
  }

  inputValue(): Promise<string> {
    this.clock?.advanceMonotonic(600_000);
    return Promise.resolve(this.value);
  }
}

export interface Handler {
  readonly count?: () => Promise<number>;
  readonly click?: () => Promise<void>;
  readonly isEnabled?: () => Promise<boolean>;
  readonly textContent?: () => Promise<string | null>;
  readonly getAttribute?: (name: string) => Promise<string | null>;
  readonly fill?: (value: string) => Promise<void>;
  readonly allTextContents?: () => Promise<readonly string[]>;
  readonly evaluateAll?: (fn: (elements: readonly unknown[], arg: unknown) => unknown, arg: unknown) => Promise<unknown>;
}

export function unscripted(key: string, method: string): never {
  throw new Error(
    `fake new-kronos page: ${JSON.stringify(key)} does not implement ${method}() — this script never `
    + "anticipated that call, and a stub that hit an unexpected call must refuse rather than guess",
  );
}

export function genericLocator(key: string, handler: Handler | undefined): Locator {
  const h = handler ?? {};
  const locator = {
    count: () => (h.count ? h.count() : unscripted(key, "count")),
    click: () => (h.click ? h.click() : unscripted(key, "click")),
    isEnabled: () => (h.isEnabled ? h.isEnabled() : unscripted(key, "isEnabled")),
    textContent: () => (h.textContent ? h.textContent() : unscripted(key, "textContent")),
    getAttribute: (name: string) => (h.getAttribute ? h.getAttribute(name) : unscripted(key, "getAttribute")),
    fill: (value: string) => (h.fill ? h.fill(value) : unscripted(key, "fill")),
    allTextContents: () => (h.allTextContents ? h.allTextContents() : unscripted(key, "allTextContents")),
    evaluateAll: (fn: (elements: readonly unknown[], arg: unknown) => unknown, arg: unknown) =>
      (h.evaluateAll ? h.evaluateAll(fn, arg) : unscripted(key, "evaluateAll")),
  };
  return locator as unknown as Locator;
}

export function emptyFrameRoot() {
  const empty = (key: string): Locator => genericLocator(key, { count: () => Promise.resolve(0) });
  return {
    getByRole: (role: string, options: Readonly<{ name?: string }>): Locator => empty(`role:${role}:${options.name ?? ""}`),
    getByText: (text: string): Locator => empty(`text:${text}`),
    locator: (selector: string): Locator => empty(`css:${selector}`),
  };
}
