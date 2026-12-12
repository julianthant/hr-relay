import { vi } from "vitest";

export interface FormOptions {
  formValid?: boolean;
  poison?: "method" | "target" | "button-action" | "button-method" | "button-target" | "duplicate" | "replacement";
}

export function stubSharePointForm(options: FormOptions, url: () => string) {
  class FormElement {
    get action() { return options.formValid === false ? "https://elsewhere.invalid/" : url(); }
    readonly method = options.poison === "method" ? "get" : "post";
    readonly target = options.poison === "target" ? "_blank" : "";
  }
  const form = new FormElement();
  class Control {
    readonly form = form;
    getClientRects() { return [{}]; }
    matches() { return false; }
  }
  class InputElement extends Control {
    value = "";
    isConnected = true;
    dispatchEvent() { return true; }
    constructor(readonly type: string) { super(); }
  }
  class ButtonElement extends Control {
    readonly type = "submit";
    readonly formTarget = options.poison === "button-target" ? "_blank" : "";
    readonly formMethod = options.poison === "button-method" ? "get" : "";
    hasAttribute() { return false; }
    get formAction() { return options.poison === "button-action" ? "https://elsewhere.invalid/" : form.action; }
  }
  const userElement = new InputElement("text"), secretElement = new InputElement("password"), buttonElement = new ButtonElement();
  const document = { querySelector: () => null, querySelectorAll: (selector: string) => selector.includes("ssousername")
    ? userElement.isConnected ? [userElement] : [] : selector.includes("ssopassword") ? [secretElement] : [buttonElement] };
  vi.stubGlobal("navigator", { serviceWorker: { controller: null, getRegistration: async () => undefined } });
  vi.stubGlobal("getComputedStyle", () => ({ visibility: "visible" }));
  vi.stubGlobal("document", document); vi.stubGlobal("HTMLFormElement", FormElement);
  vi.stubGlobal("HTMLInputElement", InputElement); vi.stubGlobal("HTMLButtonElement", ButtonElement);
  return { form, userElement, secretElement, buttonElement };
}
