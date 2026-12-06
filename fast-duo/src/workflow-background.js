import { isDuoOrigin } from './duo-origin.js';

const canonicalJson = value => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);

export function createWorkflowWorker(api) {
  let installed = false;
  let active;
  let waiter;
  const pending = new Map();
  // Duo tabs whose sign request arrived before a ceremony; installing reloads them so Duo retries inside the scope.
  const early = new Set();
  const current = (ceremony = active) => {
    if (!ceremony || ceremony !== active) throw new Error('DUO_SESSION_UNAVAILABLE');
    return ceremony;
  };
  function requireSender(sender, ceremony) {
    current(ceremony);
    requireDuoSender(sender, ceremony.tabId);
  }
  function requireDuoSender(sender, tabId) {
    if (sender.id !== api.runtime.id || !isDuoOrigin(sender.url) || sender.origin !== new URL(sender.url).origin
      || !Number.isInteger(sender.tab?.id) || sender.tab.id < 0 || !Number.isInteger(sender.frameId) || sender.frameId < 0
      || (tabId !== undefined && sender.tab.id !== tabId)
      || sender.documentLifecycle !== 'active' || typeof sender.documentId !== 'string' || !/^[a-f0-9]{32}$/i.test(sender.documentId)) throw new Error('DUO_REQUEST_REFUSED');
  }
  async function observe(sender, requestId, ceremony) {
    requireSender(sender, ceremony);
    const tab = await api.tabs.get(sender.tab.id);
    current(ceremony);
    const frame = await api.webNavigation.getFrame({ tabId: sender.tab.id, frameId: sender.frameId, documentId: sender.documentId });
    current(ceremony);
    if (tab.id !== sender.tab.id || typeof tab.url !== 'string' || frame?.url !== sender.url
      || frame.documentId !== sender.documentId || frame.documentLifecycle !== 'active') throw new Error('DUO_REQUEST_REFUSED');
    const observed = await api.tabs.sendMessage(tab.id, { type: 'RELAY_OBSERVE', requestId }, { documentId: sender.documentId });
    current(ceremony);
    if (observed?.url !== sender.url || observed.origin !== sender.origin || observed.documentActive !== true
      || !Number.isSafeInteger(observed.accountRevision) || observed.accountRevision < 0
      || !Array.isArray(observed.accountNames) || observed.accountNames.length > 20
      || observed.accountNames.some(name => typeof name !== 'string' || !/^[a-z0-9][a-z0-9._@+-]{0,127}$/i.test(name))) throw new Error('DUO_REQUEST_REFUSED');
    return { topUrl: tab.url, documentId: sender.documentId, frameId: sender.frameId, tabId: tab.id,
      url: observed.url, origin: observed.origin, accountNames: [...observed.accountNames], accountRevision: observed.accountRevision };
  }
  async function assertContext(id) {
    const ceremony = current();
    const entry = pending.get(id);
    if (!entry) throw new Error('DUO_REQUEST_REVOKED');
    const actual = await observe(entry.sender, entry.requestId, ceremony);
    current(ceremony);
    if (pending.get(id) !== entry || canonicalJson(actual) !== canonicalJson(entry.scope)) throw new Error('DUO_REQUEST_REVOKED');
  }
  function reject(id) {
    const entry = pending.get(id);
    if (entry) { pending.delete(id); entry.reject(new Error('DUO_REQUEST_REVOKED')); }
  }
  function revoke() {
    active = undefined;
    for (const id of pending.keys()) reject(id);
    if (waiter) { waiter(null); waiter = undefined; }
  }
  return Object.freeze({
    install(tabId) {
      if (active || (tabId === undefined && installed)) throw new Error('DUO_SESSION_ALREADY_INSTALLED');
      if (tabId !== undefined && (!Number.isInteger(tabId) || tabId < 0)) throw new Error('DUO_REQUEST_REFUSED');
      const ceremony = active = { tabId };
      installed = true;
      const retry = [...early].filter(id => tabId === undefined || id === tabId);
      for (const id of retry) early.delete(id);
      // A failed retry revokes the ceremony before installation rejects, so no broker stays occupied without a stop handle.
      return Promise.all(retry.map(id => api.tabs.reload(id))).then(() => undefined, error => {
        if (active === ceremony) revoke();
        for (const id of retry) early.add(id);
        throw error;
      });
    },
    async receive(message, sender) {
      // A tab outside the open ceremony keeps its own retry record for the ceremony that will be scoped to it.
      if (message?.type === 'DUO_AUTOPILOT_SIGN' && (!active || (active.tabId !== undefined && sender?.tab?.id !== active.tabId))) {
        requireDuoSender(sender, undefined);
        // Closed tabs never install, and Chrome never reuses their ids: the cap drops the oldest record instead of refusing new ones.
        early.delete(sender.tab.id);
        early.add(sender.tab.id);
        if (early.size > 20) early.delete(early.values().next().value);
        throw new Error('DUO_SESSION_UNAVAILABLE');
      }
      const ceremony = current();
      requireSender(sender, ceremony);
      if (message.type === 'DUO_WORKFLOW_ABORT') {
        for (const [id, entry] of pending) if (entry.requestId === message.requestId && entry.sender.documentId === sender.documentId
          && entry.sender.tab.id === sender.tab.id && entry.sender.frameId === sender.frameId) reject(id);
        return { aborted: true };
      }
      if (!['DUO_AUTOPILOT_SIGN', 'DUO_SETTINGS'].includes(message.type)) throw new Error('DUO_REQUEST_REFUSED');
      const requestId = message.type === 'DUO_AUTOPILOT_SIGN' ? message.request?.requestId : undefined;
      const scope = await observe(sender, requestId, ceremony);
      const confirmed = await observe(sender, requestId, ceremony);
      current(ceremony);
      if (canonicalJson(confirmed) !== canonicalJson(scope)) throw new Error('DUO_REQUEST_REFUSED');
      if (message.type === 'DUO_SETTINGS') return { enabled: true, trustClick: true, toast: true };
      const data = message.request;
      if (!data || data.origin !== sender.origin || data.rpId !== 'duosecurity.com' || typeof data.requestId !== 'string'
        || !/^[a-f0-9-]{36}$/i.test(data.requestId) || typeof data.challenge !== 'string' || !Array.isArray(data.allowCredentials)
        || pending.size >= 100 || [...pending.values()].some(entry => entry.requestId === data.requestId)) throw new Error('DUO_REQUEST_REFUSED');
      return new Promise((resolve, rejectReply) => {
        const id = crypto.randomUUID();
        const request = { id, request: { requestId: data.requestId, rpId: data.rpId, origin: data.origin,
          challenge: data.challenge, allowCredentials: data.allowCredentials, accountNames: scope.accountNames } };
        pending.set(id, { sender: { ...sender, tab: { id: sender.tab.id } }, scope, requestId: data.requestId,
          resolve, reject: rejectReply, queued: waiter ? undefined : request });
        if (waiter) { const receive = waiter; waiter = undefined; receive(request); }
      });
    },
    next() {
      current();
      for (const entry of pending.values()) {
        if (!entry.queued) continue;
        const request = entry.queued;
        entry.queued = undefined;
        return Promise.resolve(request);
      }
      if (waiter) throw new Error('DUO_BROKER_BUSY');
      return new Promise(resolve => { waiter = resolve; });
    },
    assertContext,
    async reply(id, result) {
      try {
        const ceremony = current();
        await assertContext(id);
        const entry = pending.get(id);
        current(ceremony);
        if (!entry) throw new Error('DUO_REQUEST_REVOKED');
        pending.delete(id);
        if (result.ok) entry.resolve(result.value); else entry.reject(new Error('DUO_REQUEST_REFUSED'));
      } catch (error) { reject(id); throw error; }
    },
    stop() {
      installed = true;
      revoke();
    },
  });
}

if (typeof chrome !== 'undefined') {
  const worker = createWorkflowWorker(chrome);
  globalThis.relayWorkflow = worker;
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!['DUO_AUTOPILOT_SIGN', 'DUO_SETTINGS', 'DUO_WORKFLOW_ABORT'].includes(message?.type)) return false;
    worker.receive(message, sender).then(result => sendResponse({ success: true, result }),
      () => sendResponse({ success: false, error: 'DUO_REQUEST_REFUSED' }));
    return true;
  });
}
