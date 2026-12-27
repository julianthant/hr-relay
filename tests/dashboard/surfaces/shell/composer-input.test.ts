// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { TooltipProvider } from '../../../../src/dashboard/ds/ui.js';
import { PersonPreferencesContext } from '../../../../src/dashboard/lib/person-preferences.js';
import { createPersonPreferences } from '../../../../src/dashboard/state/person-preferences-model.js';
import { worksheetCapture } from '../../../../src/dashboard/state/worksheet-capture.js';
import { createSessionDraft } from '../../../../src/dashboard/surfaces/shell/composer-model.js';
import { ComposerInput } from '../../../../src/dashboard/surfaces/shell/composer-input.js';
import { NEUTRAL_PERSON_PREFERENCES } from '../../../../src/models/config/person-preferences.js';
import { CommandExecutor, type CommandExecutionScope, type CommandOutcome } from '../../../../src/dashboard/app/commands/command-executor.js';
import { createAssistantController } from '../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js';
import { ASSISTANT_FAILURES, AssistantModelPreferenceViewSchema, type AssistantApprovalMode, type AssistantM1RespondEnvelope } from '../../../../src/models/dashboard/assistant.js';
import { AssistantModelPreferenceCommandRequestSchema, CommandResultSchema, type CommandResult } from '../../../../src/rules/commands/commands.js';
import { LOCAL_OPERATOR_ACTOR_ID } from '../../../../src/rules/identity/ids.js';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

async function press(sendShortcut: 'enter' | 'mod-enter', init: KeyboardEventInit) {
  const sent: string[] = [];
  const port = createPersonPreferences('preview', { ...NEUTRAL_PERSON_PREFERENCES, sendShortcut });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(PersonPreferencesContext.Provider, { value: port },
      createElement(ComposerInput, { draft: { initialText: 'Hello' }, onSend: async value => {
        sent.push(value.text);
        return 'settled' as const;
      } }))));
    const textarea = host.querySelector('textarea')!;
    textarea.setSelectionRange(2, 2);
    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init });
    await act(async () => { textarea.dispatchEvent(event); });
    return { sent, native: !event.defaultPrevented, text: textarea.value, caret: textarea.selectionStart };
  } finally { act(() => root.unmount()); host.remove(); }
}

describe('assistant composer send shortcut', () => {
  it('with Enter chosen, Enter sends and Shift+Enter keeps the native new line', async () => {
    expect(await press('enter', {})).toMatchObject({ sent: ['Hello'], native: false });
    expect(await press('enter', { shiftKey: true })).toMatchObject({ sent: [], native: true });
  });

  it('with Enter chosen, Command-Enter and Ctrl-Enter add a new line at the caret', async () => {
    expect(await press('enter', { metaKey: true })).toEqual({ sent: [], native: false, text: 'He\nllo', caret: 3 });
    expect(await press('enter', { ctrlKey: true })).toEqual({ sent: [], native: false, text: 'He\nllo', caret: 3 });
  });

  it('with Command-Enter chosen, Command-Enter and Ctrl-Enter send and plain Enter keeps the native new line', async () => {
    expect(await press('mod-enter', { metaKey: true })).toMatchObject({ sent: ['Hello'], native: false });
    expect(await press('mod-enter', { ctrlKey: true })).toMatchObject({ sent: ['Hello'], native: false });
    expect(await press('mod-enter', {})).toMatchObject({ sent: [], native: true, text: 'Hello' });
  });

  it('never sends while an IME composition is open', async () => {
    expect(await press('enter', { isComposing: true })).toMatchObject({ sent: [], native: true });
    expect(await press('mod-enter', { metaKey: true, isComposing: true })).toMatchObject({ sent: [], native: true });
  });
});

let mounted: Root | undefined;
afterEach(async () => {
  await act(async () => { mounted?.unmount(); });
  document.body.replaceChildren();
});

const servedPreference = { slug: 'gpt-6.1-sol', effort: 'medium' } as const;
async function mount(props: { connected?: boolean; accountNoticeShown?: boolean; initialText?: string;
  onSend?: Parameters<typeof ComposerInput>[0]['onSend']; preferences?: ReturnType<typeof createPersonPreferences> } = {}) {
  const host = document.createElement('div'); document.body.append(host); mounted = createRoot(host);
  const served = props.connected === false ? { model: { accountNoticeShown: props.accountNoticeShown } } : { model: { preference: servedPreference } };
  await act(async () => mounted?.render(createElement(PersonPreferencesContext.Provider, { value: props.preferences }, createElement(ComposerInput, {
    draft: { initialText: props.initialText }, onSend: props.onSend ?? (async () => 'settled' as const), ...served
  }))));
  return host;
}
it('names the problem of a refused file on its tile and lets it be removed', async () => {
  const host = document.body.appendChild(document.createElement('div')), refusal = ASSISTANT_FAILURES.ASSISTANT_ATTACHMENT_UNSUPPORTED;
  mounted = createRoot(host);
  await act(async () => mounted?.render(createElement(TooltipProvider, null,
    createElement(ComposerInput, { onSend: async () => 'settled' as const, onAttachFile: async () => { throw new Error(refusal); } }))));
  const input = host.querySelector<HTMLInputElement>('input[type="file"]');
  Object.defineProperty(input, 'files', { value: [new File(['x'], 'notes.exe')] });
  await act(async () => { input?.dispatchEvent(new Event('change', { bubbles: true })); });
  expect(host.querySelector('.hub-file [role="status"]')?.textContent).toBe('Type not supported');
  expect(host.querySelector('[role="alert"], [aria-label="Retry notes.exe"]')).toBeNull();
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Remove attachment notes.exe"]')?.click());
  expect(host.querySelector('.hub-file')).toBeNull();
});
it('leaves a refused file out quietly and keeps its tile until the message went', async () => {
  const host = document.body.appendChild(document.createElement('div')), marks: unknown[] = [];
  let goes = false;
  mounted = createRoot(host);
  await act(async () => mounted?.render(createElement(TooltipProvider, null, createElement(ComposerInput, { draft: { initialText: 'yes' },
    onAttachFile: async () => { throw new Error(ASSISTANT_FAILURES.ASSISTANT_ATTACHMENT_UNSUPPORTED); },
    onSend: async value => {
      marks.push([value.text, value.fileLeftOut]);
      return goes ? 'settled' as const : 'stopped' as const;
    } }))));
  const input = host.querySelector<HTMLInputElement>('input[type="file"]');
  Object.defineProperty(input, 'files', { value: [new File(['x'], 'notes.exe')] });
  await act(async () => { input?.dispatchEvent(new Event('change', { bubbles: true })); });
  const send = () => act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')?.click());
  await send();
  expect(marks).toEqual([['yes', true]]);
  expect(host.querySelectorAll('.hub-file')).toHaveLength(1);
  goes = true;
  await send();
  expect(marks).toEqual([['yes', true], ['yes', true]]);
  expect(host.querySelector('.hub-file')).toBeNull();
  expect(host.querySelector('textarea')?.value).toBe('');
});
const button = (host: HTMLElement, name: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
async function open(trigger: HTMLButtonElement) {
  await act(async () => { trigger.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })); trigger.click(); });
  return document.querySelector<HTMLElement>('[data-menu]');
}

it('shows the captured rows before Send, sends them and lets the operator remove them', async () => {
  const scope = { kind: 'selected', libraryId: 'fixture-library', sheetId: 'sheet-1', version: 3, rowIds: ['row-1'] } as const;
  worksheetCapture.publish({ key: 'rows', label: '1 selected row in Roster 1, Fixture roster', scope: { ...scope, rowIds: [...scope.rowIds] } });
  try {
    const sent: unknown[] = [];
    const host = await mount({ initialText: 'Check these rows', onSend: async value => {
      sent.push(value.worksheet);
      return 'stopped' as const;
    } });
    expect(host.querySelector('[data-worksheet-scope]')?.textContent).toMatch(/1 selected row in Roster 1, Fixture roster/u);
    await act(async () => button(host, 'Send message')?.click());
    await act(async () => button(host, 'Remove 1 selected row in Roster 1, Fixture roster')?.click());
    expect(host.querySelector('[data-worksheet-scope]')).toBeNull();
    await act(async () => button(host, 'Send message')?.click());
    expect(sent).toStrictEqual([scope, undefined]);
  } finally { await act(async () => { worksheetCapture.publish(undefined); }); }
});

async function hoverLabel(target: HTMLElement) {
  vi.useFakeTimers();
  try {
    await act(async () => { target.dispatchEvent(new MouseEvent('pointermove', { bubbles: true })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    const shown = document.querySelector('[role="tooltip"]')?.textContent;
    await act(async () => { target.dispatchEvent(new MouseEvent('pointerout', { bubbles: true, relatedTarget: document.body })); });
    return shown;
  } finally { vi.useRealTimers(); }
}

describe('served composer menus', () => {
  it('names the approval icon on hover and stays quiet once the button shows Full access in words', async () => {
    const preferences = createPersonPreferences('preview', { ...NEUTRAL_PERSON_PREFERENCES, assistantFullAccess: true });
    const host = await mount({ preferences });
    const ask = button(host, 'Ask before every action')!;
    expect(await hoverLabel(ask)).toBe('Ask before every action');
    const menu = await open(ask);
    const fullAccess = [...menu!.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(item => item.textContent?.startsWith('Full access'));
    await act(async () => { fullAccess!.click(); });
    expect(await hoverLabel(button(host, 'Full access')!)).toBeUndefined();
  });
  it('opens the approval menu with the one choice Ask before every action and no Full access', async () => {
    const host = await mount();
    const trigger = button(host, 'Ask before every action')!;
    expect(trigger.disabled).toBe(false);
    const menu = await open(trigger);
    expect(menu?.getAttribute('data-menu')).toBe('approval');
    expect([...menu!.querySelectorAll('[role="menuitemradio"]')].map(item => item.textContent)).toEqual(['Ask before every actionConfirm each proposed change.']);
    expect(menu!.textContent).not.toContain('Full access');
  });
  it('sends the selected approval mode and returns to Ask when Full access is turned off', async () => {
    const sent: AssistantApprovalMode[] = [];
    const preferences = createPersonPreferences('preview', { ...NEUTRAL_PERSON_PREFERENCES, assistantFullAccess: true });
    const setFullAccess = (enabled: boolean) => act(async () => { await preferences.change({ 'preferences.assistantFullAccess': { set: enabled } }); });
    const host = await mount({ preferences, initialText: 'Start a dry run', onSend: async value => {
      sent.push(value.approvalMode);
      return 'stopped' as const;
    } });
    const send = () => act(async () => {
      host.querySelector('textarea')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    await send();
    const menu = await open(button(host, 'Ask before every action')!);
    const fullAccess = [...menu!.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(item => item.textContent?.startsWith('Full access'));
    expect(fullAccess).toBeDefined();
    await act(async () => { fullAccess!.click(); });
    expect(button(host, 'Full access')?.classList.contains('hub-full-access')).toBe(true);
    expect(button(host, 'Full access')?.textContent).toBe('Full access');
    await send();
    await setFullAccess(false);
    expect(button(host, 'Ask before every action')).not.toBeNull();
    await send();
    await setFullAccess(true);
    expect(button(host, 'Ask before every action')).not.toBeNull();
    expect(sent).toEqual(['ask', 'full-access', 'ask']);
  });
  it('shows the served model and effort as plain text while no model choices are served', async () => {
    const host = await mount();
    const text = host.querySelector<HTMLElement>('#hub-model-text')!;
    expect(text.textContent).toBe('GPT-6.1 Sol · Medium');
    expect(text.closest('button')).toBeNull();
    expect(host.querySelector('#hub-model-trigger')).toBeNull();
  });
  it('shows the ask mode as a named icon and the composer placeholder without an ellipsis', async () => {
    const host = await mount();
    expect(button(host, 'Ask before every action')!.textContent).toBe('');
    expect(button(host, 'Ask before every action')!.title).toBe('');
    expect(button(host, 'Ask before every action')!.getAttribute('data-hover-label')).toBe('Ask before every action');
    expect(button(host, 'Ask before every action')!.querySelector('svg')).not.toBeNull();
    expect(host.querySelector('textarea')!.getAttribute('placeholder')).toBe('Ask Relay');
  });
  it('has no Voice button by role or name', async () => {
    const host = await mount();
    expect(host.querySelector('#hub-voice-trigger')).toBeNull();
    expect([...host.querySelectorAll('button')].some(item => /voice/i.test(item.getAttribute('aria-label') ?? item.textContent ?? ''))).toBe(false);
  });
  it('opens the Add files menu without a heading', async () => {
    const host = await mount();
    const menu = await open(button(host, 'Add files')!);
    expect(menu?.getAttribute('data-menu')).toBe('attach');
    expect(menu!.textContent).not.toContain('Add to this chat');
    expect(menu!.textContent).toContain('Attach file');
  });
  it('leaves the model text out while the account line above names the problem', async () => {
    const host = await mount({ connected: false, accountNoticeShown: true });
    expect(host.querySelector('#hub-model-text')).toBeNull();
    expect(host.textContent).not.toContain('Model unavailable');
  });
  it('keeps every menu button off but Add files when ChatGPT is not connected', async () => {
    const host = await mount({ connected: false });
    expect(button(host, 'Ask before every action')!.disabled).toBe(true);
    expect(host.querySelector('#hub-model-text')!.textContent).toBe('Model unavailable');
    expect(button(host, 'Add files')!.disabled).toBe(false);
  });
});

function preferenceServer() {
  let view = AssistantModelPreferenceViewSchema.parse({ profileId: crypto.randomUUID(), epoch: 1, revision: 0, preference: servedPreference });
  const feedback: CommandOutcome[] = [];
  const held = { gate: undefined as Promise<void> | undefined, refuse: false, unreadable: false };
  const client = {
    async assistantRespond(): Promise<AssistantM1RespondEnvelope> { throw new Error('a pick sends no chat turn'); },
    async assistantModelPreference() { if (held.unreadable) throw new TypeError('Failed to fetch'); return view; },
    async executeCommand(input: unknown): Promise<CommandResult> {
      const command = AssistantModelPreferenceCommandRequestSchema.parse(input);
      await held.gate;
      if (held.refuse) return CommandResultSchema.parse({ state: 'rejected', commandId: command.commandId, code: 'capability-unavailable', message: 'assistant-preference-unavailable' });
      view = AssistantModelPreferenceViewSchema.parse({ ...view, revision: command.target.expectedRevision + 1, preference: command.payload });
      return CommandResultSchema.parse({ state: 'applied', commandId: command.commandId,
        affectedTargets: [{ family: 'assistant-model-preference', profileId: command.target.profileId, revision: view.revision }] });
    },
    async executeBulkCommand(): Promise<never> { throw new Error('unexpected-bulk'); },
  };
  async function load() {
    await act(async () => mounted?.unmount());
    document.body.replaceChildren();
    const host = document.createElement('div'); document.body.append(host); mounted = createRoot(host);
    const scope: CommandExecutionScope = { actorId: LOCAL_OPERATOR_ACTOR_ID, client, authority: {}, dayRequest: {} };
    const commands = { executor: new CommandExecutor(() => scope), scope, feedback: (value: CommandOutcome) => { feedback.push(value); } };
    const controller = createAssistantController(client, { authority: 'selected', commands, preferenceChanged: next => render(next.preference) });
    function render(preference: typeof view.preference) {
      const choice = { models: [{ slug: 'gpt-6.1-sol' }, { slug: 'gpt-6.1-terra' }], choose: controller.choose };
      mounted!.render(createElement(ComposerInput, { onSend: async () => 'settled' as const, model: { preference, choice } }));
    }
    await act(async () => render(view.preference));
    return host;
  }
  return { load, feedback, held, get preference() { return view.preference; } };
}
const trigger = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('#hub-model-trigger')!;
async function choose(host: HTMLElement, label: string) {
  if (trigger(host).getAttribute('aria-expanded') !== 'true') await open(trigger(host));
  const item = [...document.querySelectorAll<HTMLElement>('[data-menu="model"] [role="menuitemradio"]')].find(row => row.textContent === label)!;
  await act(async () => { item.click(); });
}

describe('composer model menu', () => {
  it('keeps model menus and their current save handlers separate across composer lifetimes', async () => {
    const left = document.body.appendChild(document.createElement('div'));
    const right = document.body.appendChild(document.createElement('div'));
    const first = createRoot(left);
    mounted = createRoot(right);
    const original = vi.fn(async () => {}), latest = vi.fn(async () => {}), other = vi.fn(async () => {});
    const terra = { slug: 'gpt-6.1-terra', effort: 'high' } as const;
    const models = [servedPreference, terra];
    const input = (model: Parameters<typeof ComposerInput>[0]['model']) =>
      createElement(ComposerInput, { model, onSend: async () => 'settled' as const });
    try {
      await act(async () => {
        first.render(input({ preference: servedPreference, choice: { models, choose: original } }));
        mounted?.render(input({ preference: terra, choice: { models: [terra], choose: other } }));
      });
      expect(trigger(left)).toBeTruthy();
      expect(trigger(right)).toBeTruthy();
      expect(trigger(left).textContent).toBe('GPT-6.1 SolMedium');
      expect(trigger(right).textContent).toBe('GPT-6.1 TerraHigh');
      const rightMenu = await open(trigger(right));
      expect([...rightMenu!.querySelectorAll('[role="menuitemradio"]')].map(row => row.textContent))
        .toEqual(['GPT-6.1 Terra', 'Light', 'Medium', 'High', 'xHigh', 'Max']);
      await choose(right, 'GPT-6.1 Terra');
      expect(other).not.toHaveBeenCalled();
      const leftMenu = await open(trigger(left));
      expect([...leftMenu!.querySelectorAll('[role="menuitemradio"]')].map(row => row.textContent))
        .toEqual(['GPT-6.1 Sol', 'GPT-6.1 Terra', 'Light', 'Medium', 'High', 'xHigh', 'Max']);
      await act(async () => first.render(input({ preference: servedPreference, choice: { models, choose: latest } })));
      await choose(left, 'GPT-6.1 Terra');
      expect(latest.mock.calls).toEqual([[{ slug: terra.slug, effort: 'medium' }]]);
      expect(original).not.toHaveBeenCalled();
      expect(other).not.toHaveBeenCalled();
      await act(async () => first.render(input({ preference: terra })));
      expect(left.querySelector('#hub-model-text')?.textContent).toBe('GPT-6.1 Terra · High');
      expect(left.querySelector('#hub-model-trigger')).toBeNull();
    } finally {
      await act(async () => first.unmount());
    }
    expect(left.childElementCount).toBe(0);
    const menu = await open(trigger(right));
    expect([...menu!.querySelectorAll('[role="menuitemradio"]')].map(row => row.textContent))
      .toEqual(['GPT-6.1 Terra', 'Light', 'Medium', 'High', 'xHigh', 'Max']);
    await choose(right, 'Light');
    expect(other.mock.calls).toEqual([[{ slug: terra.slug, effort: 'light' }]]);
    expect(latest).toHaveBeenCalledTimes(1);
  });

  it('lists the served models and efforts, saves both picks and shows them after a reload', async () => {
    const server = preferenceServer();
    let host = await server.load();
    expect(trigger(host).getAttribute('aria-label')).toBe('Model: GPT-6.1 Sol, Medium effort');
    const menu = await open(trigger(host));
    expect([...menu!.querySelectorAll('[role="menuitemradio"]')].map(item => item.textContent)).toEqual(['GPT-6.1 Sol', 'GPT-6.1 Terra', 'Light', 'Medium', 'High', 'xHigh', 'Max']);

    await choose(host, 'GPT-6.1 Terra');
    await vi.waitFor(() => expect(server.feedback).toHaveLength(1));
    await choose(host, 'High');
    await vi.waitFor(() => expect(server.feedback).toHaveLength(2));
    expect(server.preference).toEqual({ slug: 'gpt-6.1-terra', effort: 'high' });

    host = await server.load();
    expect(trigger(host).textContent).toBe('GPT-6.1 TerraHigh');
  });

  it('shows a pick at once and goes back when the save is refused', async () => {
    const server = preferenceServer(), gate = Promise.withResolvers<void>();
    server.held.gate = gate.promise; server.held.refuse = true;
    const host = await server.load();

    await choose(host, 'Max');
    expect(trigger(host).textContent).toBe('GPT-6.1 SolMax');

    await act(async () => { gate.resolve(); });
    await vi.waitFor(() => expect(trigger(host).textContent).toBe('GPT-6.1 SolMedium'));
    expect(server.feedback.map(outcome => outcome.kind)).toEqual(['refused']);
    expect(server.preference).toEqual(servedPreference);
  });

  it('goes back and reports the failure when the preference cannot be read before saving', async () => {
    const server = preferenceServer();
    const host = await server.load();
    server.held.unreadable = true;

    await choose(host, 'Max');

    await vi.waitFor(() => expect(server.feedback.map(outcome => outcome.kind)).toEqual(['failed']));
    expect(trigger(host).textContent).toBe('GPT-6.1 SolMedium');
    expect(server.preference).toEqual(servedPreference);
  });
});

describe('grouped composer controls', () => {
  it('reads and retains the draft port, reports edits and stops the reply through the submission group', async () => {
    const retained: string[] = [], edits: string[] = [], onStop = vi.fn();
    const port = createSessionDraft('', text => { retained.push(text); });
    port.retain({ text: 'Saved draft', files: [] });
    const host = document.createElement('div');
    document.body.append(host);
    mounted = createRoot(host);
    await act(async () => mounted?.render(createElement(ComposerInput, { onSend: async () => 'settled' as const,
      draft: { port, onEdit: value => { edits.push(value); } }, submission: { onStop } })));
    const textarea = host.querySelector('textarea')!;
    expect(textarea.value).toBe('Saved draft');
    expect(retained).toEqual(['Saved draft']);
    expect(button(host, 'Stop reply')).toBeNull();

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(textarea, '');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(edits).toEqual(['']);
    expect(retained.at(-1)).toBe('');
    await act(async () => { button(host, 'Stop reply')!.click(); });
    expect(onStop).toHaveBeenCalledOnce();
  });
});
