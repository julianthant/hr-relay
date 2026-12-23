import type { AssistantModelPreference } from "../../models/config/assistant-model-preference.js";
import type { AssistantInferenceRequest } from "../../models/dashboard/assistant.js";
import { ChatGptAccountError, type ChatGptAccountAuthority, type ChatGptAccountService } from "./chatgpt-account-service.js";

export type AssistantAccount = Pick<ChatGptAccountService, "listAssistantModels" | "readAssistantModels" | "readAuthority" | "revalidateAuthority"> & {
  inferAssistant(input: AssistantInferenceRequest, signal?: AbortSignal, assertCurrent?: (recordedQuota?: boolean) => void,
    authority?: ChatGptAccountAuthority): ReturnType<ChatGptAccountService["inferAssistant"]>;
};
export type OcrAccount = Pick<ChatGptAccountService, "withOcrOperation" | "checkStatus" | "checkedModelAvailable">;
export type SubscriptionAccount = AssistantAccount & Pick<ChatGptAccountService, "prepareAssistantModelPreference">;
export type AccessSelection = { account: AssistantAccount; keyAccount: OcrAccount | undefined; current(): boolean; assertCurrent(): true };

export function routeAssistantAccount(capture: () => AccessSelection, assertCurrent: () => void) {
  const issued = new WeakMap<ChatGptAccountAuthority, { authority: ChatGptAccountAuthority; selection: AccessSelection }>();
  function issue(authority: ChatGptAccountAuthority, selection: AccessSelection) {
    selection.assertCurrent();
    const view = Object.freeze({ ...authority });
    issued.set(view, { authority, selection });
    return view;
  }
  return Object.freeze<AssistantAccount>({
    async readAuthority(admission) {
      const selection = capture();
      return issue(await selection.account.readAuthority(admission), selection);
    },
    revalidateAuthority(view, admission) {
      assertCurrent();
      const saved = issued.get(view);
      return saved !== undefined && saved.selection.current() && saved.selection.account.revalidateAuthority(saved.authority, admission);
    },
    async listAssistantModels(signal) {
      const selection = capture();
      const { catalog, authority } = await selection.account.listAssistantModels(signal);
      return { catalog, authority: issue(authority, selection) };
    },
    readAssistantModels: () => capture().account.readAssistantModels(),
    async inferAssistant(input, signal, check, view) {
      const selection = view === undefined ? capture() : issued.get(view)?.selection;
      if (selection === undefined) throw new ChatGptAccountError("CHATGPT_AUTH_INVALID");
      return selection.account.inferAssistant(input, signal, recordedQuota => { check?.(recordedQuota); selection.assertCurrent(); });
    },
  });
}

export async function prepareModelPreference(subscription: SubscriptionAccount, selection: AccessSelection, choice: AssistantModelPreference, check: () => true) {
  const assertSelection = () => { check(); return selection.assertCurrent(); };
  if (selection.account === subscription) return subscription.prepareAssistantModelPreference(choice, assertSelection);
  assertSelection();
  const { catalog, authority } = await selection.account.listAssistantModels();
  assertSelection();
  if (!catalog.models.some(model => model.slug === choice.slug)) throw new ChatGptAccountError("CHATGPT_ASSISTANT_REFUSED");
  return () => {
    assertSelection();
    if (!selection.account.revalidateAuthority(authority)) throw new ChatGptAccountError("CHATGPT_AUTH_INVALID");
    return true as const;
  };
}

export function routeOcrAccount(select: () => { account: OcrAccount; assertCurrent(): true }): OcrAccount {
  return {
    async checkStatus(signal, options) {
      const selection = select();
      const status = await selection.account.checkStatus(signal, options);
      selection.assertCurrent();
      return status;
    },
    checkedModelAvailable: model => select().account.checkedModelAvailable(model),
    withOcrOperation(readPage, signal, check) {
      const selection = select();
      return selection.account.withOcrOperation(readPage, signal, () => { check?.(); selection.assertCurrent(); });
    },
  };
}
