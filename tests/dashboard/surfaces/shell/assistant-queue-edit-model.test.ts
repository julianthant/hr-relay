// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { it } from 'vitest';
import { useQueueEdit } from '../../../../src/dashboard/surfaces/shell/assistant-queue-edit-model.js';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

it('keeps the queued-message editor closed when a key arrives between the save and the next render', async () => {
  const item = { messageId: '00000000-0000-4000-8000-000000000001', message: 'First text', attachments: [] };
  let editor: ReturnType<typeof useQueueEdit> | undefined;
  function Harness() {
    editor = useQueueEdit('chat', [item], { save: async () => true, send: async () => true });
    return null;
  }
  const root = createRoot(document.createElement('div'));
  const shown = () => editor ?? assert.fail();
  await act(async () => root.render(createElement(Harness)));
  await act(async () => shown().begin(item));
  assert.equal(shown().edit?.item, item);
  await act(async () => {
    const { end, change } = shown();
    end();
    change('Second text');
  });
  assert.equal(shown().edit, undefined);
  await act(async () => root.unmount());
});
