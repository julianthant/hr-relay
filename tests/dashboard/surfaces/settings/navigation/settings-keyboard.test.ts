// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { shortcutPlatforms } from '../../../../support/fixtures/dashboard/shortcut-platforms.js';
import { PersonPreferencesContext } from '../../../../../src/dashboard/lib/person-preferences.js';
import { createPersonPreferences } from '../../../../../src/dashboard/state/person-preferences-model.js';
import { KeyboardSection } from '../../../../../src/dashboard/surfaces/settings/navigation/settings-keyboard.js';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

it('shows Send shortcut from the person preference and saves the pick through it', async () => {
  const port = createPersonPreferences('preview');
  const saved: string[] = [];
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(PersonPreferencesContext.Provider, { value: port },
      createElement(KeyboardSection, { onSaved: notice => { saved.push(notice.title); } }))));
    const trigger = () => host.querySelector<HTMLButtonElement>('button[aria-label="Send shortcut"]');
    expect(trigger()?.dataset.value).toBe('enter');
    await act(async () => trigger()!.click());
    expect([...document.querySelectorAll<HTMLElement>('[role="option"]')].map(option => [option.dataset.value, option.textContent])).toEqual([['enter', 'Enter'], ['mod-enter', '⌘Enter']]);
    await act(async () => document.querySelector<HTMLElement>('[role="option"][data-value="mod-enter"]')!.click());
    expect(port.snapshot().value.sendShortcut).toBe('mod-enter');
    expect(trigger()?.dataset.value).toBe('mod-enter');
    expect(saved).toEqual(['Saved Send shortcut']);
  } finally { act(() => root.unmount()); host.remove(); }
});

async function mountKeyboard(saved: string[], port = createPersonPreferences('preview')) {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  await act(async () => root.render(createElement(PersonPreferencesContext.Provider, { value: port },
    createElement(KeyboardSection, { onSaved: notice => { saved.push(notice.title); } }))));
  return { port, host, done: () => { act(() => root.unmount()); host.remove(); } };
}
const byLabel = (host: HTMLElement, label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const editButtons = (host: HTMLElement, label: string) => [...host.querySelectorAll('.ds-result-row')]
  .find(row => row.querySelector('.ds-field-label')?.textContent === label)!.querySelectorAll('button[aria-label^="Edit"]');
const keyFields = () => [...document.querySelectorAll<HTMLInputElement>('[role="dialog"] input[name="shortcutKeys"]')];
const dialogButton = (text: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(button => button.textContent === text)!;
const click = (button: HTMLButtonElement) => act(async () => button.click());
async function press(target: HTMLElement, init: KeyboardEventInit) {
  const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
  await act(async () => { target.dispatchEvent(event); });
  return event;
}
async function removeKey(host: HTMLElement, action: string) {
  await click(byLabel(host, `Edit ${action} shortcut`));
  await click(byLabel(document.body, `Remove ${action} shortcut 1`));
  await click(dialogButton('Save'));
}

it('keeps the Send shortcut label while the preference saves', async () => {
  const port = createPersonPreferences('preview');
  const pending = { ...port.snapshot(), state: 'saving' as const };
  const { host, done } = await mountKeyboard([], { ...port, snapshot: () => pending });
  try {
    const send = byLabel(host, 'Send shortcut');
    expect(send.getAttribute('aria-busy')).toBe('true');
    expect(send.closest('.ds-result-row')?.querySelector('.ds-field-label')?.textContent).toBe('Send shortcut');
  } finally { done(); }
});

it('gives every command row one pencil and no bin', async () => {
  const { host, done } = await mountKeyboard([]);
  try {
    const labels = [...host.querySelectorAll('.ds-result-row')].map(row => [...row.querySelectorAll('button')].map(button => button.getAttribute('aria-label')));
    expect(labels).toEqual([['Edit Search shortcut'], ['Edit Start run shortcut'], ['Edit Next run shortcut'], ['Edit Previous run shortcut'],
      ['Edit Next run needing you shortcut'], ['Edit Open assistant shortcut'], ['Send shortcut']]);
  } finally { done(); }
});

it('changes one of two keys and saves nothing before Save', async () => {
  const saved: string[] = [];
  const { port, host, done } = await mountKeyboard(saved);
  try {
    await click(byLabel(host, 'Edit Next run shortcut'));
    expect(keyFields().map(field => [field.getAttribute('aria-label'), field.value])).toEqual([['Next run shortcut 1', 'j'], ['Next run shortcut 2', '↓']]);
    expect(dialogButton('Save').disabled).toBe(true);
    await press(keyFields()[1], { key: 'x' });
    expect(keyFields().map(field => field.value)).toEqual(['j', 'x']);
    expect(port.snapshot().value.shortcuts.bindings.next).toEqual(['j', 'ArrowDown']);
    await click(dialogButton('Save'));
    expect(port.snapshot().value.shortcuts.bindings.next).toEqual(['j', 'x']);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(saved).toEqual(['Saved Next run shortcut']);
  } finally { done(); }
});

it('removes one of two keys, moves to its empty field and keeps the other', async () => {
  const { port, host, done } = await mountKeyboard([]);
  try {
    await click(byLabel(host, 'Edit Next run shortcut'));
    await click(byLabel(document.body, 'Remove Next run shortcut 1'));
    expect(keyFields().map(field => field.value)).toEqual(['', '↓']);
    expect(document.activeElement).toBe(keyFields()[0]);
    expect(port.snapshot().value.shortcuts.bindings.next).toEqual(['j', 'ArrowDown']);
    await click(dialogButton('Save'));
    expect(port.snapshot().value.shortcuts.bindings.next).toEqual(['ArrowDown']);
  } finally { done(); }
});

it('keeps a newer binding when an old draft is saved', async () => {
  const { port, host, done } = await mountKeyboard([]);
  try {
    await click(byLabel(host, 'Edit Previous run shortcut'));
    await press(keyFields()[0], { key: 'x' });
    await act(async () => { await port.change({ 'preferences.shortcuts.bindings.previous': { set: ['p', 'ArrowUp'] } }); });
    await click(dialogButton('Save'));
    expect(port.snapshot().value.shortcuts.bindings.previous).toEqual(['p', 'ArrowUp']);
    expect(keyFields()[0].value).toBe('x');
    expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain('Shortcut changed in another window');
  } finally { done(); }
});

it('leaves a reopened shortcut alone when the earlier save finishes', async () => {
  const pending = Promise.withResolvers<boolean>();
  const port = createPersonPreferences('preview');
  const { host, done } = await mountKeyboard([], { ...port, change: () => pending.promise });
  try {
    await click(byLabel(host, 'Edit Next run shortcut'));
    await press(keyFields()[0], { key: 'x' });
    await click(dialogButton('Save'));
    await click(dialogButton('Cancel'));
    await click(byLabel(host, 'Edit Next run shortcut'));
    await press(keyFields()[0], { key: 'y' });
    await act(async () => pending.resolve(true));
    expect(keyFields()[0].value).toBe('y');
  } finally { done(); }
});

it.each(['Cancel', 'Escape'])('drops the changes on %s and returns to the pencil', async way => {
  const { port, host, done } = await mountKeyboard([]);
  try {
    byLabel(host, 'Edit Next run shortcut').focus();
    await click(byLabel(host, 'Edit Next run shortcut'));
    await click(byLabel(document.body, 'Remove Next run shortcut 2'));
    if (way === 'Cancel') await click(dialogButton('Cancel'));
    else await press(keyFields()[1], { key: 'Escape' });
    await act(async () => { await new Promise(done => setTimeout(done, 0)); });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(port.snapshot().value.shortcuts.bindings.next).toEqual(['j', 'ArrowDown']);
    expect(document.activeElement).toBe(byLabel(host, 'Edit Next run shortcut'));
  } finally { done(); }
});

it('locks the submitted shortcut and keeps focus while a save has no answer yet', async () => {
  const port = createPersonPreferences('preview');
  const sent: string[][] = [];
  const { host, done } = await mountKeyboard([], { ...port, change: async patch => {
    sent.push(Object.keys(patch));
    await port.change(patch);
    return new Promise<boolean>(() => undefined);
  } });
  try {
    await click(byLabel(host, 'Edit Next run shortcut'));
    await press(keyFields()[0], { key: 'x' });
    dialogButton('Save').focus();
    await click(dialogButton('Save'));
    expect(port.snapshot().value.shortcuts.bindings.next).toEqual(['x', 'ArrowDown']);
    expect(dialogButton('Save').getAttribute('aria-disabled')).toBe('true');
    expect(dialogButton('Save').disabled).toBe(false);
    await click(dialogButton('Save'));
    expect(sent).toEqual([['preferences.shortcuts.bindings.next']]);
    expect(byLabel(document.body, 'Remove Next run shortcut 2').disabled).toBe(true);
    await press(keyFields()[1], { key: 'y' });
    expect(keyFields().map(field => field.value)).toEqual(['x', '↓']);
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain('Shortcut changed');
    expect(document.activeElement).toBe(dialogButton('Save'));
  } finally { done(); }
});

it('keeps Save off when another window changes the open command', async () => {
  const { port, host, done } = await mountKeyboard([]);
  try {
    await click(byLabel(host, 'Edit Previous run shortcut'));
    await act(async () => { await port.change({ 'preferences.shortcuts.bindings.previous': { set: ['p', 'ArrowUp'] } }); });
    expect(port.snapshot().value.shortcuts.bindings.previous).toEqual(['p', 'ArrowUp']);
    expect(dialogButton('Save').disabled).toBe(true);
  } finally { done(); }
});

it.each(['Cancel', 'Escape'])('leaves no refusal on the page after %s', async way => {
  const { host, done } = await mountKeyboard([]);
  try {
    await click(byLabel(host, 'Edit Search shortcut'));
    await press(keyFields()[0], { key: 'r' });
    await click(dialogButton('Save'));
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Shortcut already assigned');
    if (way === 'Cancel') await click(dialogButton('Cancel'));
    else await press(keyFields()[0], { key: 'Escape' });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(host.textContent).not.toContain('Shortcut already assigned');
  } finally { done(); }
});

it('leaves Tab to the dialog and ignores a held key', async () => {
  const { host, done } = await mountKeyboard([]);
  try {
    await click(byLabel(host, 'Edit Next run shortcut'));
    const tab = await press(keyFields()[0], { key: 'Tab' });
    const held = await press(keyFields()[0], { key: 'Enter', repeat: true });
    expect(tab.defaultPrevented).toBe(false);
    expect(held.defaultPrevented).toBe(true);
    expect(keyFields().map(field => field.value)).toEqual(['j', '↓']);
  } finally { done(); }
});

it('shows, edits and removes the Open assistant shortcut', async () => {
  const { port, host, done } = await mountKeyboard([]);
  try {
    expect(byLabel(host, 'Edit Search shortcut')).toBeTruthy();
    expect(byLabel(host, 'Edit Start run shortcut')).toBeTruthy();
    expect(editButtons(host, 'Search')).toHaveLength(1);
    expect(editButtons(host, 'Start run')).toHaveLength(1);
    expect(host.textContent).toContain('⌘J');
    await act(async () => byLabel(host, 'Edit Open assistant shortcut').click());
    const keys = document.querySelector<HTMLInputElement>('input[name="shortcutKeys"]')!;
    await act(async () => { keys.dispatchEvent(new KeyboardEvent('keydown', { key: 'o', metaKey: true, bubbles: true, cancelable: true })); });
    await act(async () => [...document.querySelectorAll('button')].find(button => button.textContent === 'Save')!.click());
    expect(port.snapshot().value.shortcuts.bindings).toMatchObject({ assistant: ['Meta+o'] });
    await removeKey(host, 'Open assistant');
    expect(port.snapshot().value.shortcuts.bindings).toMatchObject({ assistant: [] });
    expect(host.textContent).toContain('Unassigned');
  } finally { done(); }
});

it('Reset all to defaults restores every shortcut and says so', async () => {
  const saved: string[] = [];
  const { port, host, done } = await mountKeyboard(saved);
  try {
    await removeKey(host, 'Search');
    expect(port.snapshot().value.shortcuts.bindings.search).toEqual([]);
    await act(async () => [...host.querySelectorAll('button')].find(button => button.textContent === 'Reset all to defaults')!.click());
    expect(port.snapshot().value.shortcuts.bindings.search).toEqual(['/']);
    expect(saved.at(-1)).toBe('Shortcuts reset to defaults');
  } finally { done(); }
});

it('shows a duplicate shortcut as one plain sentence', async () => {
  const { host, done } = await mountKeyboard([]);
  try {
    await act(async () => byLabel(host, 'Edit Search shortcut').click());
    const keys = document.querySelector<HTMLInputElement>('input[name="shortcutKeys"]')!;
    await act(async () => { keys.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true, cancelable: true })); });
    await act(async () => [...document.querySelectorAll('button')].find(button => button.textContent === 'Save')!.click());
    const text = document.querySelector('[role="dialog"]')?.textContent ?? '';
    expect(text).toContain('Shortcut already assigned');
    expect(text).not.toContain('{');
  } finally { done(); }
});


it('disables sample keyboard changes and emits no saved notice', async () => {
  const saved: string[] = [];
  const { port, host, done } = await mountKeyboard(saved, createPersonPreferences('sample'));
  try {
    expect(host.textContent).not.toContain('Sample dashboard is read-only.');
    const edit = byLabel(host, 'Edit Search shortcut');
    const send = byLabel(host, 'Send shortcut');
    const reset = [...host.querySelectorAll('button')].find(button => button.textContent === 'Reset all to defaults');
    expect(edit.disabled).toBe(true);
    expect(host.querySelector('button[aria-label^="Remove"]')).toBeNull();
    expect(send.disabled).toBe(true);
    expect(reset?.disabled).toBe(true);
    await act(async () => {
      edit.click();
      send.click();
      reset?.click();
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(port.snapshot().value.sendShortcut).toBe('enter');
    expect(saved).toEqual([]);
  } finally { done(); }
});

it('shows no read-only words in a sample', async () => {
  const { host, done } = await mountKeyboard([], createPersonPreferences('sample'));
  try {
    expect(host.textContent).not.toMatch(/read-only/iu);
  } finally { done(); }
});

it('shows no save notice when readback alone recovered a shortcut change', async () => {
  const saved: string[] = [];
  const port = createPersonPreferences('preview');
  const { host, done } = await mountKeyboard(saved, { ...port, change: async () => 'recovered' });
  try {
    const trigger = byLabel(host, 'Send shortcut');
    await act(async () => trigger.click());
    await act(async () => document.querySelector<HTMLElement>('[role="option"][data-value="mod-enter"]')!.click());
    expect(saved).toEqual([]);
  } finally { done(); }
});

it.each(shortcutPlatforms)('shows and edits the saved binding on $platform', async ({ platform, modifier, label, custom, send }) => {
  const system = vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform);
  const { port, host, done } = await mountKeyboard([]);
  try {
    expect(host.textContent).toContain(label);
    const search = host.querySelector<HTMLInputElement>('input[aria-label="Search shortcuts"]')!;
    for (const [query, row] of [[label, 'Open assistant'], [send, 'Send shortcut'], ['', 'Search']]) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(search, query);
        search.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(host.querySelector('.ds-result-row .ds-field-label')?.textContent).toBe(row);
    }
    await click(byLabel(host, 'Send shortcut'));
    expect(document.querySelector('[role="option"][data-value="mod-enter"]')?.textContent).toBe(send);
    await click(document.querySelector<HTMLButtonElement>('[role="option"][data-value="mod-enter"]')!);
    await click(byLabel(host, 'Edit Open assistant shortcut'));
    const field = keyFields()[0];
    if (platform === 'Win32') {
      expect((await press(field, { key: 'r', modifierAltGraph: true })).defaultPrevented).toBe(false);
      expect(field.value).toBe(label);
      for (const init of [{ key: 'PageUp' }, { key: 'PageDown' }, { key: 'w' }, { key: 't' }, { key: 'n' },
        { key: '@', altKey: true }, { key: 'F4', ctrlKey: false, altKey: true }, { key: 'F11', ctrlKey: false }]) {
        expect((await press(field, { ctrlKey: true, ...init })).defaultPrevented).toBe(false);
        expect(field.value).toBe(label);
      }
    }
    await press(field, { key: '/', shiftKey: true, ...modifier });
    expect(field.value).toBe(platform === 'Win32' ? 'Ctrl+/' : '⌘⇧/');
    await press(field, { key: 'b', ...modifier });
    expect(field.value).toBe(custom);
    await click(dialogButton('Save'));
    expect(port.snapshot().value.shortcuts.bindings.assistant).toEqual([platform === 'Win32' ? 'Ctrl+b' : 'Meta+b']);
    expect(host.textContent).toContain(custom);
  } finally {
    done();
    system.mockRestore();
  }
});

it('keeps two Windows collisions and a reserved binding while saving an unrelated edit', async () => {
  const system = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32');
  const port = createPersonPreferences('preview');
  await port.change({
    'preferences.shortcuts.bindings.start': { set: ['Ctrl+/'] },
    'preferences.shortcuts.bindings.search': { set: ['Meta+w', 'Meta+b'] },
    'preferences.shortcuts.bindings.attention': { set: ['Ctrl+b'] },
  });
  const before = port.snapshot().value.shortcuts.bindings;
  const { host, done } = await mountKeyboard([], port);
  try {
    expect(host.textContent?.match(/Inactive/g)).toHaveLength(3);
    expect(host.textContent).not.toContain('Ctrl+W');
    await click(byLabel(host, 'Edit Next run shortcut'));
    await press(keyFields()[0], { key: 'x' });
    await click(dialogButton('Save'));
    expect(port.snapshot().value.shortcuts.bindings).toEqual({ ...before, next: ['x', 'ArrowDown'] });
    await click(byLabel(host, 'Edit Start run shortcut'));
    await press(keyFields()[0], { key: 'v', ctrlKey: true });
    await click(dialogButton('Save'));
    expect(host.textContent?.match(/Inactive/g)).toHaveLength(2);
    await click(byLabel(host, 'Edit Search shortcut'));
    expect(keyFields().map(field => field.value)).toEqual(['Inactive', 'Inactive']);
    await press(keyFields()[0], { key: 'y', ctrlKey: true });
    expect(keyFields().map(field => field.value)).toEqual(['Ctrl+Y', 'Inactive']);
    await click(dialogButton('Save'));
    expect(port.snapshot().value.shortcuts.bindings.search).toEqual(['Ctrl+y', 'Meta+b']);
  } finally {
    done();
    system.mockRestore();
  }
});

it('refuses a translated conflict before saving and when a queued save sees newer shortcuts', async () => {
  const system = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32');
  const port = createPersonPreferences('preview');
  const current = port.snapshot().value;
  const latest = { ...current.shortcuts, bindings: { ...current.shortcuts.bindings, attention: ['Meta+b'] } };
  let attempts = 0;
  const { host, done } = await mountKeyboard([], { ...port, change: async (_patch, validate) => {
    attempts++;
    validate?.({ ...current, shortcuts: latest });
    return true;
  } });
  try {
    await click(byLabel(host, 'Edit Start run shortcut'));
    await press(keyFields()[0], { key: '/', ctrlKey: true, shiftKey: true });
    expect(keyFields()[0].value).toBe('Ctrl+/');
    await click(dialogButton('Save'));
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Shortcut already assigned');
    expect(attempts).toBe(0);
    await press(keyFields()[0], { key: 'b', ctrlKey: true });
    await click(dialogButton('Save'));
    expect(attempts).toBe(1);
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Shortcut already assigned');
    expect(keyFields()[0].value).toBe('Ctrl+B');
  } finally {
    done();
    system.mockRestore();
  }
});
